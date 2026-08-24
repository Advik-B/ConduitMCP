//! ClassDB introspection (whitepaper section 8 "API introspection"),
//! registered by both personalities so the agent can ground itself in the
//! exact engine build. Read-only. List-style ops paginate per section 7.1.

use godot::builtin::VariantType;
use godot::classes::ClassDb;
use godot::prelude::*;
use godot::register::info::PropertyHint;
use serde_json::{json, Value};

use crate::dispatcher::{FrameContext, HandlerOutcome};
use crate::handlers::args::{optional_bool, optional_str, optional_u64, require_str};
use crate::protocol::BridgeError;

const DEFAULT_CLASS_LIMIT: u64 = 100;
const DEFAULT_MEMBER_LIMIT: u64 = 50;

// PROPERTY_USAGE_GROUP | PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_SUBGROUP:
// inspector section markers in get_property_list output, not real properties.
const GROUP_MARKER_USAGE: i64 = 64 | 128 | 256;

pub fn classdb(args: &Value, _ctx: &FrameContext) -> HandlerOutcome {
    HandlerOutcome::Done((|| {
        let op = require_str(args, "op")?;
        match op.as_str() {
            "list_classes" => list_classes(args),
            "class_info" => class_info(args),
            "properties" => members(args, list_properties),
            "methods" => members(args, list_methods),
            "signals" => members(args, list_signals),
            "constants" => members(args, list_constants),
            "enums" => members(args, list_enums),
            "parents" => parents(args),
            "exists" => exists(args),
            other => Err(BridgeError::InvalidArgs(format!(
                "unknown op '{other}'; expected list_classes, class_info, properties, methods, signals, constants, enums, parents, or exists"
            ))),
        }
    })())
}

/// Slice a full item list into the section 7.1 pagination envelope. Shared
/// with the node-query handlers, which paginate the same way.
pub fn paginate(items: Vec<Value>, limit: u64, offset: u64) -> Value {
    let total = items.len() as u64;
    let start = offset.min(total) as usize;
    let end = offset.saturating_add(limit).min(total) as usize;
    let has_more = (end as u64) < total;
    json!({
        "items": items[start..end].to_vec(),
        "total_count": total,
        "has_more": has_more,
        "next_offset": if has_more { json!(end as u64) } else { Value::Null },
    })
}

fn require_class(args: &Value) -> Result<String, BridgeError> {
    let class = require_str(args, "class")?;
    if !ClassDb::singleton().class_exists(class.as_str()) {
        return Err(BridgeError::InvalidArgs(format!("class '{class}' does not exist in this engine build")));
    }
    Ok(class)
}

pub(crate) fn dict_str(dict: &VarDictionary, key: &str) -> String {
    dict.get(&GString::from(key)).map(|v| v.to_string()).unwrap_or_default()
}

pub(crate) fn dict_i64(dict: &VarDictionary, key: &str) -> i64 {
    dict.get(&GString::from(key)).and_then(|v| v.try_to::<i64>().ok()).unwrap_or(0)
}

/// A readable type label for a property/argument dictionary: the class name
/// for object types, otherwise the canonical Variant type name. Instance
/// method dictionaries (`get_script_method_list`) share this shape, so the
/// project-tools handlers reuse these readers.
pub(crate) fn type_label(dict: &VarDictionary) -> String {
    let class_name = dict_str(dict, "class_name");
    if !class_name.is_empty() {
        return class_name;
    }
    VariantType { ord: dict_i64(dict, "type") as i32 }.godot_type_name().to_string()
}

/// The engine's name for a property hint ordinal, or `None` for no hint.
///
/// The name comes from gdext's generated table rather than a local one, so it
/// tracks the engine build the bridge is loaded into. An ordinal the build does
/// not publish still gets an answer: 4.7.1 emits hint 41 on three `ArrayMesh`
/// properties while its own `PropertyHint` enum skips 41, and reporting nothing
/// there would hide a hint that exists.
fn hint_name(hint_ord: i64) -> Option<String> {
    if hint_ord == PropertyHint::NONE.ord() as i64 {
        return None;
    }
    let published = i32::try_from(hint_ord).ok().and_then(PropertyHint::try_from_ord).map(|hint| hint.as_str());
    match published {
        Some(name) if !name.is_empty() => Some(name.to_string()),
        _ => Some(format!("UNKNOWN_{hint_ord}")),
    }
}

/// Add the engine's `hint` and `hint_string` to an already-built member entry.
///
/// Both keys are omitted when the engine has nothing to say, so an entry that
/// gains nothing keeps its previous shape byte for byte. They are added beside
/// `type` rather than folded into it: `type` answers one question for every
/// member, and a hint answers a different one per kind -- an element class for
/// `ARRAY_TYPE`, a value list for `ENUM`, bounds for `RANGE` -- which no single
/// type string can carry.
///
/// The `prefix` distinguishes a method's return hint from its arguments', since
/// both land on the one method entry.
fn add_hint(entry: &mut Value, dict: &VarDictionary, prefix: &str) {
    let Some(map) = entry.as_object_mut() else {
        return;
    };
    if let Some(name) = hint_name(dict_i64(dict, "hint")) {
        map.insert(format!("{prefix}hint"), json!(name));
    }
    let hint_string = dict_str(dict, "hint_string");
    if !hint_string.is_empty() {
        map.insert(format!("{prefix}hint_string"), json!(hint_string));
    }
}

/// The `{name, type}` argument entries of a method or signal dictionary.
/// gdext's Array conversion is strict about the element type and the engine
/// does not document whether `args` is typed, so both shapes are accepted; a
/// single wrong guess would silently report every method as argument-free.
fn args_json(dict: &VarDictionary) -> Vec<Value> {
    let Some(value) = dict.get(&GString::from("args")) else {
        return Vec::new();
    };
    let arg_entry = |arg: &VarDictionary| {
        let mut entry = json!({ "name": dict_str(arg, "name"), "type": type_label(arg) });
        add_hint(&mut entry, arg, "");
        entry
    };
    if let Ok(typed) = value.try_to::<Array<VarDictionary>>() {
        return typed.iter_shared().map(|arg| arg_entry(&arg)).collect();
    }
    value
        .try_to::<VarArray>()
        .map(|arr| {
            arr.iter_shared()
                .filter_map(|item| item.try_to::<VarDictionary>().ok())
                .map(|arg| arg_entry(&arg))
                .collect()
        })
        .unwrap_or_default()
}

fn list_classes(args: &Value) -> Result<Value, BridgeError> {
    let filter = optional_str(args, "filter").map(|f| f.to_lowercase());
    let limit = optional_u64(args, "limit").unwrap_or(DEFAULT_CLASS_LIMIT);
    let offset = optional_u64(args, "offset").unwrap_or(0);

    let mut names: Vec<String> = ClassDb::singleton()
        .get_class_list()
        .to_vec()
        .into_iter()
        .map(|s| s.to_string())
        .filter(|name| filter.as_deref().is_none_or(|f| name.to_lowercase().contains(f)))
        .collect();
    names.sort_unstable();
    Ok(paginate(names.into_iter().map(Value::String).collect(), limit, offset))
}

fn class_info(args: &Value) -> Result<Value, BridgeError> {
    let class = require_class(args)?;
    let no_inheritance = optional_bool(args, "no_inheritance").unwrap_or(false);
    let db = ClassDb::singleton();
    let parent = db.get_parent_class(class.as_str()).to_string();
    Ok(json!({
        "class": class,
        "parent": if parent.is_empty() { Value::Null } else { json!(parent) },
        "instantiable": db.can_instantiate(class.as_str()),
        "counts": {
            "properties": db.class_get_property_list_ex(class.as_str()).no_inheritance(no_inheritance).done().len(),
            "methods": db.class_get_method_list_ex(class.as_str()).no_inheritance(no_inheritance).done().len(),
            "signals": db.class_get_signal_list_ex(class.as_str()).no_inheritance(no_inheritance).done().len(),
            "constants": db.class_get_integer_constant_list_ex(class.as_str()).no_inheritance(no_inheritance).done().len(),
            "enums": db.class_get_enum_list_ex(class.as_str()).no_inheritance(no_inheritance).done().len(),
        },
    }))
}

/// Shared shell for the paginated member ops: parse the common arguments once
/// and delegate to the per-member listing function.
fn members(args: &Value, list: fn(&str, bool) -> Vec<Value>) -> Result<Value, BridgeError> {
    let class = require_class(args)?;
    let no_inheritance = optional_bool(args, "no_inheritance").unwrap_or(false);
    let limit = optional_u64(args, "limit").unwrap_or(DEFAULT_MEMBER_LIMIT);
    let offset = optional_u64(args, "offset").unwrap_or(0);
    Ok(paginate(list(&class, no_inheritance), limit, offset))
}

fn list_properties(class: &str, no_inheritance: bool) -> Vec<Value> {
    ClassDb::singleton()
        .class_get_property_list_ex(class)
        .no_inheritance(no_inheritance)
        .done()
        .iter_shared()
        .filter(|dict| dict_i64(dict, "usage") & GROUP_MARKER_USAGE == 0)
        .map(|dict| {
            let mut entry = json!({ "name": dict_str(&dict, "name"), "type": type_label(&dict) });
            add_hint(&mut entry, &dict, "");
            entry
        })
        .collect()
}

fn list_methods(class: &str, no_inheritance: bool) -> Vec<Value> {
    ClassDb::singleton()
        .class_get_method_list_ex(class)
        .no_inheritance(no_inheritance)
        .done()
        .iter_shared()
        .map(|dict| {
            let ret = dict.get(&GString::from("return")).and_then(|v| v.try_to::<VarDictionary>().ok());
            let return_type = ret
                .as_ref()
                .map(|ret| {
                    if dict_i64(ret, "type") == 0 && dict_str(ret, "class_name").is_empty() {
                        "void".to_string()
                    } else {
                        type_label(ret)
                    }
                })
                .unwrap_or_else(|| "void".to_string());
            // `static` is what makes the `class:<Class>` target scheme
            // discoverable: it is the one bit that says whether a method can be
            // called without an instance.
            let mut entry = json!({
                "name": dict_str(&dict, "name"),
                "return_type": return_type,
                "args": args_json(&dict),
                "static": crate::handlers::call::method_dict_is_static(&dict),
            });
            // A return carries a hint the same way an argument does, which is
            // how `get_children` reports Node as its element class.
            if let Some(ret) = ret.as_ref() {
                add_hint(&mut entry, ret, "return_");
            }
            entry
        })
        .collect()
}

fn list_signals(class: &str, no_inheritance: bool) -> Vec<Value> {
    ClassDb::singleton()
        .class_get_signal_list_ex(class)
        .no_inheritance(no_inheritance)
        .done()
        .iter_shared()
        .map(|dict| json!({ "name": dict_str(&dict, "name"), "args": args_json(&dict) }))
        .collect()
}

fn list_constants(class: &str, no_inheritance: bool) -> Vec<Value> {
    let db = ClassDb::singleton();
    db.class_get_integer_constant_list_ex(class)
        .no_inheritance(no_inheritance)
        .done()
        .to_vec()
        .into_iter()
        .map(|name| {
            let value = db.class_get_integer_constant(class, name.to_string().as_str());
            json!({ "name": name.to_string(), "value": value })
        })
        .collect()
}

fn list_enums(class: &str, no_inheritance: bool) -> Vec<Value> {
    let db = ClassDb::singleton();
    db.class_get_enum_list_ex(class)
        .no_inheritance(no_inheritance)
        .done()
        .to_vec()
        .into_iter()
        .map(|enum_name| {
            let enum_string = enum_name.to_string();
            let constants: Vec<Value> = db
                .class_get_enum_constants_ex(class, enum_string.as_str())
                .no_inheritance(no_inheritance)
                .done()
                .to_vec()
                .into_iter()
                .map(|constant| {
                    let value = db.class_get_integer_constant(class, constant.to_string().as_str());
                    json!({ "name": constant.to_string(), "value": value })
                })
                .collect();
            json!({ "name": enum_string, "constants": constants })
        })
        .collect()
}

fn parents(args: &Value) -> Result<Value, BridgeError> {
    let class = require_class(args)?;
    let db = ClassDb::singleton();
    let mut chain = Vec::new();
    let mut current = class.clone();
    loop {
        let parent = db.get_parent_class(current.as_str()).to_string();
        if parent.is_empty() {
            break;
        }
        chain.push(json!(parent));
        current = parent;
    }
    Ok(json!({ "class": class, "parents": chain }))
}

fn exists(args: &Value) -> Result<Value, BridgeError> {
    let class = require_str(args, "class")?;
    let db = ClassDb::singleton();
    let class_exists = db.class_exists(class.as_str());
    let mut result = json!({ "class": class, "class_exists": class_exists });
    if let Some(method) = optional_str(args, "method") {
        result["method_exists"] = json!(class_exists && db.class_has_method(class.as_str(), method.as_str()));
    }
    if let Some(signal) = optional_str(args, "signal") {
        result["signal_exists"] = json!(class_exists && db.class_has_signal(class.as_str(), signal.as_str()));
    }
    if let Some(property) = optional_str(args, "property") {
        let found = class_exists
            && db
                .class_get_property_list(class.as_str())
                .iter_shared()
                .any(|dict| dict_str(&dict, "name") == property);
        result["property_exists"] = json!(found);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ctx() -> FrameContext {
        FrameContext { frame_index: 1, last_delta_ms: 16.0 }
    }

    fn assert_invalid_args(outcome: HandlerOutcome) {
        match outcome {
            HandlerOutcome::Done(Err(err)) => assert_eq!(err.code(), "invalid_args"),
            _ => panic!("expected an invalid_args error before any engine call"),
        }
    }

    #[test]
    fn classdb_requires_op() {
        assert_invalid_args(classdb(&json!({}), &ctx()));
    }

    #[test]
    fn classdb_rejects_unknown_op() {
        assert_invalid_args(classdb(&json!({ "op": "nope" }), &ctx()));
    }

    #[test]
    fn paginate_slices_and_reports() {
        let items: Vec<Value> = (0..10).map(|n| json!(n)).collect();
        let page = paginate(items.clone(), 4, 0);
        assert_eq!(page["items"].as_array().unwrap().len(), 4);
        assert_eq!(page["total_count"], 10);
        assert_eq!(page["has_more"], true);
        assert_eq!(page["next_offset"], 4);

        let tail = paginate(items.clone(), 4, 8);
        assert_eq!(tail["items"].as_array().unwrap().len(), 2);
        assert_eq!(tail["has_more"], false);
        assert!(tail["next_offset"].is_null());

        let past_end = paginate(items, 4, 50);
        assert_eq!(past_end["items"].as_array().unwrap().len(), 0);
        assert_eq!(past_end["has_more"], false);
    }

    #[test]
    fn hint_name_omits_the_absent_hint() {
        assert!(hint_name(PropertyHint::NONE.ord() as i64).is_none());
    }

    #[test]
    fn hint_name_reads_the_engine_table() {
        assert_eq!(hint_name(PropertyHint::ARRAY_TYPE.ord() as i64).as_deref(), Some("ARRAY_TYPE"));
        assert_eq!(hint_name(PropertyHint::ENUM.ord() as i64).as_deref(), Some("ENUM"));
        assert_eq!(hint_name(PropertyHint::RANGE.ord() as i64).as_deref(), Some("RANGE"));
    }

    /// 4.7.1 reports hint 41 on three `ArrayMesh` properties while omitting 41
    /// from its own `PropertyHint` enum. Naming it `UNKNOWN_41` keeps the fact
    /// that a hint is set, which returning `None` would throw away.
    #[test]
    fn hint_name_still_answers_for_an_unpublished_ordinal() {
        assert_eq!(hint_name(41).as_deref(), Some("UNKNOWN_41"));
        assert_eq!(hint_name(9999).as_deref(), Some("UNKNOWN_9999"));
        assert_eq!(hint_name(-3).as_deref(), Some("UNKNOWN_-3"));
    }

    #[test]
    fn paginate_handles_empty_input() {
        let page = paginate(Vec::new(), 10, 0);
        assert_eq!(page["total_count"], 0);
        assert_eq!(page["has_more"], false);
        assert!(page["next_offset"].is_null());
    }
}
