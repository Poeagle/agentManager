//! Per-period projections and chart ranks. Summaries consume model leaves,
// not the parent subtotal, to avoid charging the same request twice.
use super::ranking::{add, array, parse};
use indexmap::IndexMap;
use napi::{Error, Result};
use napi_derive::napi;
use serde_json::{json, Value as V};
use std::collections::HashSet;

fn references(dst: &mut V, row: &V) {
    if let Some(refs) = row["usd_references"].as_array().filter(|r| !r.is_empty()) {
        if !dst["usd_references"].is_array() {
            dst["usd_references"] = json!([])
        }
        let target = dst["usd_references"].as_array_mut().unwrap();
        for r in refs {
            if let Some(found) = target
                .iter_mut()
                .find(|x| x["reason"] == r["reason"] && x["model"] == r["model"])
            {
                for k in ["amount", "requests"] {
                    add(&mut found[k], r[k].as_f64().unwrap_or(0.))
                }
            } else {
                target.push(r.clone())
            }
        }
    }
}
fn breakdown(dst: &mut V, src: &V, k: &str) {
    if dst.get(k).is_none() {
        dst[k] = src[k].clone()
    } else if !src[k].is_object() {
        dst[k] = V::Null
    } else if dst[k].is_object() {
        for field in ["input", "cache", "output", "reasoning"] {
            dst[k][field] = json!(dst[k][field]
                .as_f64()
                .zip(src[k][field].as_f64())
                .map(|(a, b)| a + b));
        }
    }
}
fn coverage(dst: &mut V, src: &V, known: bool) {
    for (k, n) in [("total", 1.), ("covered", if known { 1. } else { 0. })] {
        add(&mut dst[k], src[k].as_f64().unwrap_or(n))
    }
}
struct Period {
    value: V,
    count: usize,
    projects: HashSet<String>,
    ranks: Ranks,
}
type Ranks = IndexMap<(String, String), V>;
fn rank(ranks: &mut Ranks, project: &V, leaf: &V) {
    let name = leaf["model"].as_str().unwrap_or("");
    for (kind, key, label, path) in [
        (
            "project",
            project[0].as_str().unwrap_or(""),
            project[1].as_str().unwrap_or(""),
            &project[2],
        ),
        (
            "model",
            name,
            if name.is_empty() {
                "未知模型"
            } else {
                name
            },
            &V::Null,
        ),
    ] {
        let r=ranks.entry((kind.into(),key.into())).or_insert_with(||{
 let mut item=json!({"kind":kind,"key":key,"label":label,"tokens":null,"amount":null,"quota":null,"api_amount":null});
 if path.is_string(){item["path"]=path.clone()}item
 });
        if r["path"] != *path {
            r.as_object_mut().unwrap().remove("path");
        }
        for (key, v) in [
            ("tokens", &leaf["tokens"]["total_tokens"]),
            ("amount", &leaf["estimated_usd"]),
            ("api_amount", &leaf["api_cost"]["amount"]),
            ("quota", &leaf["actual_quota"]),
        ] {
            if let Some(n) = v.as_f64().filter(|n| *n >= 0.) {
                add(&mut r[key], n)
            }
        }
        references(r, leaf);
    }
}
impl Period {
    fn new(date: &V, hour: &V, hourly: bool) -> Self {
        let mut value = json!({"date":date,"tokens":{},"estimated_credits":null,"estimated_usd":null,"actual_quota":null,"credit_coverage":{},"usd_coverage":{}});
        if hourly {
            value["hour"] = hour.clone()
        }
        Self {
            value,
            count: 0,
            projects: HashSet::new(),
            ranks: Ranks::new(),
        }
    }
    fn include(&mut self, leaf: &V) {
        let row = &mut self.value;
        if let Some(fields) = leaf["tokens"].as_object() {
            for (k, v) in fields {
                if self.count == 0 {
                    row["tokens"][k] = v.clone()
                } else if row["tokens"].get(k).is_none() {
                    row["tokens"][k] = V::Null
                }
            }
            for (k, total) in row["tokens"].as_object_mut().unwrap().iter_mut() {
                if self.count > 0 {
                    *total = json!(total
                        .as_f64()
                        .zip(leaf["tokens"][k].as_f64())
                        .map(|(a, b)| a + b))
                }
            }
        }
        self.count += 1;
        for (name, cover, detail) in [
            ("estimated_usd", "usd_coverage", "usd_breakdown"),
            ("estimated_credits", "credit_coverage", "cost_breakdown"),
        ] {
            let known = leaf[name].as_f64();
            coverage(&mut row[cover], &leaf[cover], known.is_some());
            if let Some(n) = known {
                add(&mut row[name], n);
                breakdown(row, leaf, detail);
                if name == "estimated_usd" {
                    references(row, leaf);
                    if n > 0. {
                        let k = "usd_per_quota_point";
                        if row.get(k).is_none() {
                            row[k] = leaf[k].clone()
                        } else if row[k].as_f64() != leaf[k].as_f64() {
                            row[k] = V::Null
                        }
                    }
                }
            }
        }
        if let Some(n) = leaf["actual_quota"].as_f64() {
            add(&mut row["actual_quota"], n)
        }
        if let Some(api) = leaf.get("api_cost").filter(|v| v.is_object()) {
            let a = &mut row["api_cost"];
            if a.is_null() {
                *a = json!({"amount":null,"coverage":{}})
            }
            coverage(
                &mut a["coverage"],
                &api["coverage"],
                !api["amount"].is_null(),
            );
            if let Some(n) = api["amount"].as_f64() {
                add(&mut a["amount"], n);
                breakdown(a, api, "breakdown")
            }
        }
    }
    fn finish(mut self) -> V {
        let row = &mut self.value;
        row["project_count"] = self.projects.len().into();
        for k in ["usd_breakdown", "cost_breakdown", "usd_per_quota_point"] {
            if row[k].is_null() {
                row.as_object_mut().unwrap().remove(k);
            }
        }
        if row["api_cost"].is_object() && row["api_cost"]["breakdown"].is_null() {
            row["api_cost"].as_object_mut().unwrap().remove("breakdown");
        }
        self.value
    }
}
#[napi]
pub fn summarize_periods(text: String, hourly: bool, limit: u32) -> Result<String> {
    super::cache::reuse(if hourly { 1 } else { 2 }, limit, &text, || {
        summarize(&text, hourly, limit)
    })
}
fn summarize(text: &str, hourly: bool, limit: u32) -> Result<String> {
    let data = parse(text)?;
    let mut periods = IndexMap::new();
    let mut ranks = Ranks::new();
    let mut count = 0;
    for row in array(&data)? {
        let key = if hourly && row[1].is_string() {
            &row[1]
        } else {
            &row[0]
        };
        let group = periods
            .entry(key)
            .or_insert_with(|| Period::new(&row[0], &row[1], hourly));
        group
            .projects
            .insert(row[2][0].as_str().unwrap_or("").to_owned());
        for leaf in array(&row[3])? {
            group.include(leaf);
            if row[4] == true {
                if count <= 30000 {
                    let before = group.ranks.len();
                    rank(&mut group.ranks, &row[2], leaf);
                    count += group.ranks.len() - before
                }
                if ranks.len() <= limit as usize {
                    rank(&mut ranks, &row[2], leaf)
                }
            }
        }
    }
    let mut summary = vec![];
    let mut buckets = vec![];
    for (key, mut p) in periods {
        if count <= 30000 && !p.ranks.is_empty() {
            buckets.push(json!([
                key,
                std::mem::take(&mut p.ranks)
                    .into_values()
                    .collect::<Vec<_>>()
            ]));
        }
        summary.push(p.finish())
    }
    let mut output = json!({});
    output["periods"] = V::Array(summary);
    if count <= 30000 {
        output["buckets"] = V::Array(buckets)
    }
    if ranks.len() <= limit as usize {
        output["ranks"] = V::Array(ranks.into_values().collect())
    }
    Ok(output.to_string())
}

// A zero reading, an unknown price and a missing receipt are distinct.
#[napi]
pub fn interval_weights(text: String, change: f64) -> Result<String> {
    let rows = parse(&text)?;
    let mut sums = IndexMap::<&str, f64>::new();
    let mut total = 0.;
    for row in array(&rows)? {
        let Some(hour) = row[0].as_str().filter(|s| !s.is_empty()) else {
            return Ok("null".into());
        };
        let Some(amount) = row[1].as_f64().filter(|x| *x >= 0.) else {
            return Ok("null".into());
        };
        total += amount;
        *sums.entry(hour).or_default() += amount;
    }
    if !total.is_finite() {
        return Err(Error::from_reason("Invalid weight"));
    }
    if total <= 0. {
        return Ok("null".into());
    }
    let single = sums.len() == 1;
    let hours: Vec<_> = sums
        .into_iter()
        .map(|(h, v)| (h, if single { change } else { change * v / total }))
        .collect();
    Ok(json!({"hours":hours,"weight":total}).to_string())
}
