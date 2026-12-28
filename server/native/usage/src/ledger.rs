//! The platform supplies the authorized ledger slice and commits the returned
//! event identities and checkpoints in one transaction.
use super::ranking::{array, parse, FIELDS};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use indexmap::IndexMap;
use napi::{Error, Result};
use napi_derive::napi;
use serde_json::{json, Value as V};
use std::collections::{HashMap, HashSet};
#[napi]
pub fn resolve_candidates(text: String, replay: bool) -> Result<Option<String>> {
    let input = parse(&text)?;
    let known: HashSet<_> = array(&input["known"])?
        .iter()
        .filter_map(V::as_str)
        .collect();
    let mut added = HashMap::new();
    let mut conflicts = vec![];
    let mut events = vec![];
    let mut groups = IndexMap::<String, V>::new();
    let mut keys = HashMap::<&str, Vec<u8>>::new();
    for event in array(&input["candidates"])? {
        let alias = event["alias_key"].as_str();
        let request = event["request_key"].as_str();
        let key = alias
            .filter(|a| known.contains(*a) && request.is_some_and(|r| !known.contains(r)))
            .or_else(|| event["key"].as_str())
            .ok_or_else(|| Error::from_reason("Invalid receipt"))?;
        let tokens = &event["tokens"];
        if (!replay && known.contains(key)) || added.contains_key(key) {
            if request == Some(key) {
                let old: &V = added.get(key).copied().unwrap_or(&input["prior"][key]);
                if FIELDS.iter().any(|k| {
                    !old[*k].is_null()
                        && !tokens[*k].is_null()
                        && old[*k].as_f64() != tokens[*k].as_f64()
                }) {
                    let counters: V = FIELDS
                        .iter()
                        .map(|k| (k.to_string(), tokens[*k].clone()))
                        .collect();
                    conflicts.push(json!({"key":key,"tokens":counters}));
                }
            }
            continue;
        }
        added.insert(key, tokens);
        let mut row = event.clone();
        row.as_object_mut().unwrap().remove("alias_key");
        row["key"] = key.into();
        if event["previous_day"].is_string() {
            row["previously_seen"] = known.contains(key).into()
        }
        events.push(row);
        let day = event["day"]
            .as_str()
            .ok_or_else(|| Error::from_reason("Invalid receipt day"))?;
        keys.entry(day)
            .or_default()
            .extend(hex::decode(key).map_err(|_| Error::from_reason("Invalid request identity"))?);
        let id = json!([
            day,
            event["cwd"],
            event["model"],
            event["tier"],
            FIELDS.map(|k| !tokens[k].is_null())
        ])
        .to_string();
        let summary=groups.entry(id).or_insert_with(||json!({"day":day,"cwd":event["cwd"],"model":event["model"],"tier":event["tier"],"requests":0,"tokens":tokens}));
        let count = summary["requests"].as_u64().unwrap_or(0);
        if count > 0 {
            for k in FIELDS {
                if let Some(value) = tokens[k].as_u64() {
                    let total = summary["tokens"][k].as_u64().unwrap_or(0) + value;
                    if total > 9007199254740991 {
                        return Ok(None);
                    }
                    summary["tokens"][k] = total.into();
                }
            }
        }
        summary["requests"] = (count + 1).into();
    }
    let keys: V = keys
        .into_iter()
        .map(|(k, v)| (k.to_string(), V::String(B64.encode(v))))
        .collect();
    let mut result = json!({"event_keys":keys});
    result["events"] = V::Array(events);
    result["rows"] = V::Array(groups.into_values().collect());
    if !conflicts.is_empty() {
        result["conflicts"] = V::Array(conflicts)
    }
    Ok(Some(result.to_string()))
}

#[napi]
pub fn project_rows(text: String, current: bool) -> Result<String> {
    let data = parse(&text)?;
    let mut groups = IndexMap::new();
    let mut summaries = vec![];
    for row in array(&data)? {
        if array(row)?.len() < 12 {
            summaries.push(row.clone());
            continue;
        }
        let time = &row[if current { 10 } else { 9 }];
        let tokens = &row[5];
        let key = json!([
            time,
            row[2],
            row[3],
            row[4],
            row[7],
            row[8],
            FIELDS.map(|k| !tokens[k].is_null())
        ])
        .to_string();
        let entry = groups.entry(key).or_insert_with(|| {
            json!([row[0], time, row[2], row[3], row[4], {}, 0, row[7], row[8]])
        });
        entry[6] = json!(entry[6].as_f64().unwrap_or(0.) + row[6].as_f64().unwrap_or(0.));
        for k in FIELDS {
            entry[5][k] = json!(tokens[k]
                .as_f64()
                .map(|n| entry[5][k].as_f64().unwrap_or(0.) + n))
        }
    }
    Ok(V::Array(groups.into_values().chain(summaries).collect()).to_string())
}
