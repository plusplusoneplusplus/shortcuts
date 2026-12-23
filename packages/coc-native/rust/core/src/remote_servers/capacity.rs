//! How much room a server has for another sandbox thread, as agents and the
//! server picker see it. Never a path, URL or credential.

use super::gb;
use crate::devtunnel::js::number_string;
use crate::ralph::json::Js;

/// The connection word for a runtime status.
pub(super) fn connection(status: &Js) -> &'static str {
    match status {
        Js::Str(status) if status == "online" => "online",
        Js::Str(status) if status == "connecting" => "connecting",
        Js::Str(status) if status == "idle" => "not-connected",
        Js::Undef => "not-connected",
        _ => "offline",
    }
}

/// Why a machine has no room for another thread now: as many busy sandboxes
/// as its limit, or less available memory than it keeps free.
pub(super) fn host_busy(load: &Js) -> Option<String> {
    let number = |key: &str| load.prop(key).to_number();
    let (busy, most) = (number("busySandboxes"), number("maxBusy"));
    if busy >= most {
        let cpus = number("cpus");
        return Some(format!(
            "{} sandbox{} already working there (limit {} on {} CPU{})",
            number_string(busy),
            if busy == 1.0 { " is" } else { "es are" },
            number_string(most),
            number_string(cpus),
            if cpus == 1.0 { "" } else { "s" },
        ));
    }
    let (available, keep) = (number("availableMemBytes"), number("minAvailableMemBytes"));
    (keep > 0.0 && available < keep).then(|| {
        format!(
            "only {} GB of memory is available (keeps {} GB free)",
            number_string(gb(available)),
            number_string(gb(keep)),
        )
    })
}

fn gb_of(value: Js) -> Js {
    match value {
        Js::Undef => Js::Undef,
        bytes => Js::Num(gb(bytes.to_number())),
    }
}

fn machine(load: &Js) -> Js {
    if !load.truthy() {
        return Js::Undef;
    }
    let memory = Js::obj(vec![
        ("total", gb_of(load.prop("totalMemBytes"))),
        ("available", gb_of(load.prop("availableMemBytes"))),
    ]);
    Js::obj(vec![
        ("cpus", load.prop("cpus")),
        ("loadAvg1m", load.prop("loadAvg1m")),
        ("memGb", memory),
        ("busySandboxes", load.prop("busySandboxes")),
        ("maxBusy", load.prop("maxBusy")),
        ("busy", Js::opt_str(host_busy(load).as_deref())),
    ])
}

/// A sandbox manager's status as one row shows it.
pub(super) fn summarize(status: &Js) -> Js {
    let disk = status.prop("disk");
    Js::obj(vec![
        ("state", status.prop("state")),
        ("slots", status.prop("capacity")),
        ("perRepo", status.prop("perRepo")),
        (
            "disk",
            Js::obj(vec![
                ("freeGb", gb_of(disk.prop("freeBytes"))),
                ("minFreeGb", gb_of(disk.prop("minFreeBytes"))),
                ("cacheGb", gb_of(disk.prop("cacheBytes"))),
            ]),
        ),
        ("cachedRepos", status.prop("cachedRepos")),
        ("signIns", status.prop("auth")),
        ("machine", machine(&status.prop("host"))),
    ])
}
