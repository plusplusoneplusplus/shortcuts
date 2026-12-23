//! Replays `fixtures/delegation/golden.json` (what coc's pre-port TypeScript
//! answered) against `core::delegation`. The fixture's generator describes the
//! case format.

use coc_native_core::delegation::run;
use coc_native_core::ralph::json::Js;

const HERE: &str = "11111111-1111-4111-8111-111111111111";

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

/// Writes out the fixture's `$repeat` and `$undefined` values.
fn expand(value: &Js) -> Js {
    match value {
        Js::Obj(entries) => match entries.as_slice() {
            [(key, _)] if key == "$undefined" => Js::Undef,
            [(key, repeat)] if key == "$repeat" => {
                let [part, count] = items(repeat) else { panic!("a bad $repeat") };
                let count = count.to_number() as usize;
                match part {
                    Js::Arr(part) => Js::Arr(vec![part[0].clone(); count]),
                    part => Js::Str(part.js_string().repeat(count)),
                }
            }
            entries => {
                Js::Obj(entries.iter().map(|(key, value)| (key.clone(), expand(value))).collect())
            }
        },
        Js::Arr(items) => Js::Arr(items.iter().map(expand).collect()),
        other => other.clone(),
    }
}

fn replace(owner: &mut Js, path: &[&str], value: Js) {
    let Some((key, rest)) = path.split_first() else {
        *owner = value;
        return;
    };
    if let Js::Arr(items) = owner {
        replace(&mut items[key.parse::<usize>().unwrap()], rest, value);
        return;
    }
    let mut inner = owner.prop(key);
    replace(&mut inner, rest, value);
    if matches!(inner, Js::Undef) {
        owner.remove(key);
    } else {
        owner.set(key, inner);
    }
}

/// The recorded answer with the operation's own values filled in.
fn fill(answer: &Js, op: &Js) -> Js {
    match answer {
        Js::Obj(entries) => match entries.as_slice() {
            [(key, own)] if key == "$same" => {
                own.js_string().split('/').fold(op.clone(), |value, key| match &value {
                    Js::Arr(items) => items[key.parse::<usize>().unwrap()].clone(),
                    value => value.prop(key),
                })
            }
            entries => {
                Js::Obj(entries.iter().map(|(key, value)| (key.clone(), fill(value, op))).collect())
            }
        },
        Js::Arr(items) => Js::Arr(items.iter().map(|item| fill(item, op)).collect()),
        other => other.clone(),
    }
}

/// Text with object keys sorted and `undefined` keys left out.
fn text(value: &Js) -> String {
    fn sort(value: &Js) -> Js {
        match value {
            Js::Arr(items) => Js::Arr(items.iter().map(sort).collect()),
            Js::Obj(entries) => {
                let mut entries: Vec<_> =
                    entries.iter().map(|(k, v)| (k.clone(), sort(v))).collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                Js::Obj(entries)
            }
            other => other.clone(),
        }
    }
    sort(value).stringify().unwrap_or_else(|| "undefined".into())
}

#[test]
fn every_step_answers_what_it_did() {
    let data_dir = std::env::temp_dir().join(format!("coc-delegation-{}", std::process::id()));
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::write(
        data_dir.join("server-identity.json"),
        format!("{{\"serverIdentity\":\"{HERE}\"}}"),
    )
    .unwrap();

    let golden = Js::parse(include_str!("fixtures/delegation/golden.json")).unwrap();
    let cases = golden.prop("cases");
    assert!(items(&cases).len() > 3_000);
    let mut wrong = Vec::new();
    for case in items(&cases) {
        let mut op = golden.prop("bases").prop(&case.prop("base").js_string());
        for change in items(&case.prop("patch")) {
            let [path, value] = items(change) else { panic!("a bad patch") };
            let path = path.js_string();
            replace(&mut op, &path.split('/').collect::<Vec<_>>(), expand(value));
        }
        let recorded = text(&fill(&case.prop("answer"), &op));
        // A journal's rows reach the step as the file's text.
        let input = op.spread(vec![
            ("raw", op.prop("rows").stringify().map_or(Js::Undef, Js::Str)),
            ("dataDir", Js::str(data_dir.to_string_lossy())),
        ]);
        let answer = text(&match run(&input) {
            Ok(value) => Js::obj(vec![("value", value)]),
            Err(refusal) => Js::obj(vec![("refused", refusal.to_js())]),
        });
        if answer != recorded {
            let name = text(&Js::Arr(vec![case.prop("base"), case.prop("patch")]));
            wrong.push(format!("{name}\n  now {answer}\n  was {recorded}"));
        }
    }
    std::fs::remove_dir_all(&data_dir).unwrap();
    let shown: Vec<_> = wrong.iter().take(12).cloned().collect();
    assert!(wrong.is_empty(), "{} answers differ:\n{}", wrong.len(), shown.join("\n"));
}

#[test]
fn refusals_never_quote_a_secret() {
    let secret = "ab".repeat(32);
    let claim = Js::obj(vec![("version", Js::str(&*secret)), ("proofToken", Js::str(&*secret))]);
    for op in ["claims.parse", "claims.admit", "admissions.claim"] {
        let op = Js::obj(vec![
            ("op", Js::str(op)),
            ("claim", claim.clone()),
            ("input", claim.clone()),
            ("serverIdentity", Js::str(HERE)),
        ]);
        let refusal = text(&run(&op).unwrap_err().to_js());
        assert!(!refusal.contains(&secret), "{refusal}");
    }
}
