//! Prices are supplied by the platform catalog. Allocation always uses the
//! complete account period, including receipts with an unknown owner.
use indexmap::IndexMap;
use napi::{Error, Result};
use napi_derive::napi;
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
pub(super) const FIELDS: [&str; 5] = [
    "input_tokens",
    "cached_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
];
pub(super) fn parse(text: &str) -> Result<V> {
    serde_json::from_str(text).map_err(|_| Error::from_reason("Invalid usage data"))
}
pub(super) fn array(v: &V) -> Result<&[V]> {
    v.as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| Error::from_reason("Invalid usage array"))
}
fn positive(n: f64) -> bool {
    (0.0..=9007199254740991.0).contains(&n) && n.fract() == 0.
}
fn calculate(i: f64, c: f64, o: f64, r: f64, rate: [f64; 3]) -> Option<[f64; 4]> {
    if ![i, c, o].into_iter().all(positive) || i < c || c > 0. && rate[1] < 0. {
        return None;
    }
    Some([
        (i - c) * rate[0] / 1e6,
        c * rate[1].max(0.) / 1e6,
        o * rate[2] / 1e6,
        if positive(r) && r <= o {
            r * rate[2] / 1e6
        } else {
            -1.
        },
    ])
}
#[napi]
pub fn token_cost(
    input: f64,
    cached: f64,
    output: f64,
    reasoning: f64,
    input_rate: f64,
    cache_rate: f64,
    output_rate: f64,
) -> Option<Vec<f64>> {
    calculate(
        input,
        cached,
        output,
        reasoning,
        [input_rate, cache_rate, output_rate],
    )
    .map(|v| v.to_vec())
}
fn price(row: &V, plan: &V) -> Option<(f64, V)> {
    let [i, c, o, r, _] = FIELDS.map(|k| row[k].as_f64().unwrap_or(-1.));
    let bands = plan["bands"].as_array()?;
    let band = if bands.len() == 1 {
        &bands[0]
    } else {
        if bands.iter().any(|b| b["min_input_tokens"].is_null()) {
            return None;
        }
        bands
            .iter()
            .rev()
            .find(|b| b["min_input_tokens"].as_f64().is_some_and(|n| i >= n))?
    };
    if band["max_input_tokens"].as_f64().is_some_and(|n| i > n) {
        return None;
    }
    let rates = &band["rates"];
    let rate = [
        rates["input"].as_f64()?,
        rates["cached"].as_f64().unwrap_or(-1.),
        rates["output"].as_f64()?,
    ];
    let mut values = calculate(i, c, o, r, rate)?;
    let mut sum = values[0] + values[1] + values[2];
    if let Some(factor) = plan["multiplier"].as_f64() {
        let divisor = plan["divisor"].as_f64()?;
        sum = sum * factor / divisor;
        let mult = factor / 1e6;
        values = [
            (i - c) * rate[0] * mult / divisor,
            c * rate[1].max(0.) * mult / divisor,
            o * rate[2] * mult / divisor,
            if values[3] < 0. {
                -1.
            } else {
                r * rate[2] * mult / divisor
            },
        ];
    }
    Some((
        sum,
        json!({"input":values[0],"cache":values[1],"output":values[2],"reasoning":(values[3]>=0.).then_some(values[3])}),
    ))
}
fn metrics(name: &V) -> V {
    json!({"name":name,"requests":0,"tokens":{},"estimated_usd":null,"usd_coverage":{"covered":0,"total":0},"actual_quota":null})
}
pub(super) fn add(dst: &mut V, n: f64) {
    *dst = json!(dst.as_f64().unwrap_or(0.) + n)
}
fn record_activity(dst: &mut V, value: &V) {
    if let Some(ms) = value.as_i64() {
        if dst["last_active_ms"].as_i64().is_none_or(|prev| ms > prev) {
            dst["last_active_ms"] = ms.into();
        }
    }
}
fn merge(dst: &mut V, values: &V, count: f64, dirs: f64, cost: Option<(f64, &V, f64)>) {
    add(&mut dst["requests"], count);
    add(&mut dst["usd_coverage"]["total"], count);
    if dirs > 0. {
        add(&mut dst["directory_requests"], dirs)
    }
    for k in FIELDS {
        if dst["tokens"].get(k).is_some_and(V::is_null) {
            continue;
        }
        if let Some(n) = values[k].as_f64().filter(|v| *v >= 0.) {
            add(&mut dst["tokens"][k], n)
        } else {
            dst["tokens"][k] = V::Null
        }
    }
    if let Some((amount, b, covered)) = cost {
        add(&mut dst["usd_coverage"]["covered"], covered);
        add(&mut dst["estimated_usd"], amount);
        if b.is_object() {
            if dst["usd_breakdown"].is_null() {
                dst["usd_breakdown"] = b.clone()
            } else {
                for k in ["input", "cache", "output", "reasoning"] {
                    dst["usd_breakdown"][k] = json!(dst["usd_breakdown"][k]
                        .as_f64()
                        .zip(b[k].as_f64())
                        .map(|(a, b)| a + b))
                }
            }
        }
    }
}
#[napi]
pub fn summarize_receipts(text: String) -> Result<String> {
    let input = parse(&text)?;
    let mut groups = Groups::new();
    accumulate(&input, &input["rows"], &mut groups)?;
    Ok(V::Array(groups.into_values().collect()).to_string())
}

type Groups = IndexMap<(V, V), V>;
fn accumulate(input: &V, rows: &V, groups: &mut Groups) -> Result<()> {
    for row in array(rows)? {
        let project = &input["projects"][row["_project"].as_u64().unwrap_or(0) as usize];
        let inferred = if row["allow_directory"] == 1 {
            &project["user"]
        } else {
            &V::Null
        };
        let user = if row["sender"].is_null() {
            inferred
        } else {
            &row["sender"]
        };
        let id = (row["cwd"].clone(), user.clone());
        let fact = groups.entry(id).or_insert_with(
            || json!({"user":user,"project":project,"metrics":metrics(&json!(""))}),
        );
        let plan = &input["plans"][row["_rate"].as_u64().unwrap_or(0) as usize];
        let cost = price(row, plan);
        record_activity(&mut fact["metrics"], &row["at_ms"]);
        if matches!(row["tier"].as_str(), Some("fast" | "priority" | "ultrafast")) {
            add(&mut fact["metrics"]["accelerated_requests"], 1.);
        }
        merge(
            &mut fact["metrics"],
            row,
            1.,
            if inferred.is_null() { 0. } else { 1. },
            cost.as_ref().map(|(a, b)| (*a, b, 1.)),
        );
    }
    Ok(())
}

// A generation names one verified, sealed prefix in one worker. The open
// minute is provisional and must never seed a later fold.
thread_local! {
    static SEALED: std::cell::RefCell<Vec<(String, Groups)>> = const { std::cell::RefCell::new(Vec::new()) };
}
#[napi]
pub fn update_receipt_groups(
    parent: Option<String>,
    next: String,
    data: String,
) -> Result<Option<String>> {
    let input = parse(&data)?;
    SEALED.with(|cell| {
        let mut entries = cell.borrow_mut();
        let mut groups = match parent {
            Some(key) => {
                let Some(index) = entries.iter().position(|(id, _)| *id == key) else {
                    return Ok(None);
                };
                entries.remove(index).1
            }
            None => Groups::new(),
        };
        accumulate(&input, &input["closed"], &mut groups)?;
        let mut visible = groups.clone();
        accumulate(&input, &input["live"], &mut visible)?;
        if groups.len() <= 128
            && next.len() <= 128
            && serde_json::to_vec(&groups.values().collect::<Vec<_>>())
                .is_ok_and(|v| v.len() <= 131072)
        {
            if entries.len() >= 16 {
                entries.remove(0);
            }
            entries.push((next, groups));
        }
        Ok(Some(V::Array(visible.into_values().collect()).to_string()))
    })
}

// Keep the ordered sums, including unknown counters, in this worker only.
// Exact equality covers sender corrections, directory labels, pricing and
// every token field. Replaying a suffix preserves floating-point addition order.
struct ReceiptBatch {
    context: String,
    prefix: String,
    groups: Groups,
}
thread_local! {
    static BATCHES: std::cell::RefCell<Vec<ReceiptBatch>> = const { std::cell::RefCell::new(Vec::new()) };
}

#[napi]
pub fn summarize_receipt_batch(context: String, rows: String) -> Result<String> {
    let input = parse(&context)?;
    let prefix = rows
        .strip_suffix(']')
        .filter(|s| s.starts_with('['))
        .ok_or_else(|| Error::from_reason("Invalid receipt batch"))?;
    BATCHES.with(|cell| {
        let mut batches = cell.borrow_mut();
        let hit = batches.iter().rposition(|b| {
            b.context == context
                && prefix
                    .strip_prefix(&b.prefix)
                    .is_some_and(|suffix| suffix.is_empty() || suffix.starts_with(','))
        });
        let groups = if let Some(i) = hit {
            let mut previous = batches.remove(i);
            let tail = &prefix[previous.prefix.len()..];
            if !tail.is_empty() {
                let added = parse(&format!("[{}]", &tail[1..]))?;
                accumulate(&input, &added, &mut previous.groups)?;
            }
            previous.groups
        } else {
            let mut all = Groups::new();
            accumulate(&input, &parse(&rows)?, &mut all)?;
            all
        };
        let out = serde_json::to_string(&groups.values().collect::<Vec<_>>())
            .map_err(|_| Error::from_reason("Invalid receipt totals"))?;
        // Eight bounded entries cover separate days, quota segments and
        // accounts. Never retain a large project tree or a full history.
        if prefix.len() >= 4096
            && prefix.len() <= 2 * 1024 * 1024
            && context.len() <= 65536
            && groups.len() <= 128
            && out.len() <= 131072
        {
            if batches.len() >= 8 {
                batches.remove(0);
            }
            batches.push(ReceiptBatch {
                context,
                prefix: prefix.to_owned(),
                groups,
            });
        }
        Ok(out)
    })
}
fn share(amount: Option<f64>, total: f64, points: Option<f64>) -> Option<f64> {
    let a = amount?;
    let p = points?;
    (total > 0. && p >= 0. && a >= 0. && a <= total + 1e-9 * total.max(1.))
        .then(|| p * (a / total).min(1.))
}
type Tree = IndexMap<V, Node>;
struct Node {
    row: V,
    children: Tree,
    paths: HashSet<String>,
}
fn finish(tree: Tree, total: f64, points: Option<f64>, partial: &mut bool) -> Vec<V> {
    let mut rows = vec![];
    for Node {
        mut row,
        children,
        paths,
    } in tree.into_values()
    {
        if paths.len() == 1 {
            row["cwd"] = json!(paths.into_iter().next())
        } else if paths.len() > 1 {
            row["directory_count"] = paths.len().into()
        }
        row["actual_quota"] = json!(share(row["estimated_usd"].as_f64(), total, points));
        *partial |= row["unattributed"] == true
            || row["tokens"]["total_tokens"].is_null()
            || row["usd_coverage"]["covered"].as_f64() < row["requests"].as_f64();
        if !children.is_empty() {
            row["children"] = V::Array(finish(children, total, points, partial))
        }
        rows.push(row);
    }
    let score = |r: &V| {
        [
            &r["actual_quota"],
            &r["estimated_usd"],
            &r["tokens"]["total_tokens"],
        ]
        .map(|v| v.as_f64().unwrap_or(-1.))
    };
    rows.sort_by(|a, b| {
        score(b)
            .partial_cmp(&score(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    rows
}
fn rank(input: &V, levels: &[&str]) -> Result<V> {
    let day = &input["day"];
    let weekly = &input["weekly"];
    let daily = day.is_object();
    let mut view = if daily {
        let mut v = json!({"view":"day","cycle":null});
        for k in [
            "date",
            "checked_at",
            "timezone",
            "observed",
            "report_generated_at",
            "quota_segments",
        ] {
            if let Some(x) = day.get(k) {
                v[k] = x.clone()
            }
        }
        v
    } else {
        json!({"view":"cycle","cycle":weekly["cycle"]})
    };
    let mut result = view.clone();
    if levels.len() > 1 {
        result["dimension"] = levels[0].into();
        result["secondary"] = levels[1].into()
    }
    result["partial"] = true.into();
    result["rows"] = json!([]);
    result["version"] = V::Null;
    result["total_rows"] = 0.into();
    result["next_offset"] = V::Null;
    if !daily && !weekly.is_object() {
        return Ok(result);
    }
    let points = if daily {
        day["observed"].as_f64()
    } else {
        weekly["cycle"]["used_percent"].as_f64()
    };
    let mut root = Tree::new();
    let mut count = 0;
    for fact in array(&input["facts"])? {
        let project = &fact["project"];
        let m = &fact["metrics"];
        let mut tree = &mut root;
        for &level in levels {
            let id = if level == "project" {
                &project["key"]
            } else {
                &fact[level]
            };
            let node = tree.entry(id.clone()).or_insert_with(|| {
                count += 1;
                let name = match level {
                    "project" => &project["project_name"],
                    "user" if id.is_null() => &json!("未归属"),
                    _ => id,
                };
                let mut row = metrics(name);
                if level == "user" && id.is_null() {
                    row["unattributed"] = true.into()
                }
                Node {
                    row,
                    children: Tree::new(),
                    paths: HashSet::new(),
                }
            });
            if count > 20000 {
                result["overflow"] = true.into();
                result.as_object_mut().unwrap().remove("secondary");
                return Ok(result);
            }
            record_activity(&mut node.row, &m["last_active_ms"]);
            if let Some(n) = m["accelerated_requests"].as_f64() {
                add(&mut node.row["accelerated_requests"], n);
            }
            if daily && level == "project" && project["super_agent"].is_null() {
                if let Some(path) = project["cwd"].as_str() {
                    node.paths.insert(path.into());
                }
            }
            let dirs = if level == "user" {
                m["directory_requests"].as_f64().unwrap_or(0.)
            } else {
                0.
            };
            merge(
                &mut node.row,
                &m["tokens"],
                m["requests"].as_f64().unwrap_or(0.),
                dirs,
                m["estimated_usd"].as_f64().map(|a| {
                    (
                        a,
                        &m["usd_breakdown"],
                        m["usd_coverage"]["covered"].as_f64().unwrap_or(0.),
                    )
                }),
            );
            tree = &mut node.children;
        }
    }
    let sum = root
        .values()
        .filter_map(|n| n.row["estimated_usd"].as_f64())
        .sum::<f64>();
    let denominator = day
        .get("accountUsd")
        .map_or(sum, |x| x.as_f64().unwrap_or(0.));
    let mut partial = weekly["partial"] == true
        || day["partial"] == true
        || (sum - denominator).abs() > 1e-9 * denominator.max(1.)
        || points.is_none()
        || sum <= 0. && points.unwrap_or(0.) > 0.;
    let rows = finish(root, denominator, points, &mut partial);
    let mut h = Sha256::new();
    serde_json::to_writer(
        &mut h,
        &(&input["account"], &mut view, levels, partial, &rows),
    )
    .map_err(|_| Error::from_reason("ranking version"))?;
    result["version"] = hex::encode(h.finalize())[..24].into();
    result["partial"] = partial.into();
    result["total_rows"] = rows.len().into();
    result["rows"] = V::Array(rows);
    Ok(result)
}
#[napi]
pub fn account_ranking_orders(text: String) -> Result<String> {
    let input = parse(&text)?;
    let mut orders = json!({});
    if input["day"].is_null() {
        orders["flat"] = rank(&input, &["project"])?
    }
    for [a, b] in [["project", "user"], ["user", "project"]] {
        orders[format!("{a}{b}")] = rank(&input, &[a, b])?;
    }
    Ok(orders.to_string())
}
#[napi]
pub fn allocate_period(text: String) -> Result<String> {
    let data = parse(&text)?;
    let mut amounts: HashMap<&V, f64> = HashMap::new();
    let mut points: HashMap<&V, f64> = HashMap::new();
    for h in array(&data["samples"])? {
        *points.entry(&h[0]).or_default() += h[1].as_f64().unwrap_or(0.)
    }
    let rows = array(&data["rows"])?;
    for row in rows {
        for x in array(&row[1])? {
            if let Some(v) = x.as_f64().filter(|v| *v >= 0.) {
                *amounts.entry(&row[0]).or_default() += v
            }
        }
    }
    let mut remaining = points.clone();
    let mut output = vec![];
    for row in rows {
        let total = amounts.get(&row[0]).copied().unwrap_or(0.);
        let p = points.get(&row[0]).copied();
        let rate = p.filter(|n| *n > 0. && total > 0.).map(|n| total / n);
        let mut q = None;
        let mut items = vec![];
        for m in array(&row[1])? {
            let v = share(m.as_f64(), total, p);
            items.push(v);
            if let Some(v) = v {
                q = Some(q.unwrap_or(0.) + v);
                if let Some(n) = remaining.get_mut(&row[0]) {
                    *n -= v
                }
            }
        }
        output.push(json!([rate, q, items]));
    }
    Ok(json!({"rows":output,"complete":remaining.values().all(|n|n.abs()<1e-8)}).to_string())
}
