//! Moving a thread's sandbox to another server: who owns it at every moment.
//!
//! The project's server keeps one [`Phase`] per move and tells the two
//! sandboxes what to do. Its commands can arrive late, twice or not at all,
//! and any of the three servers can stop at any point. What decides is one
//! stored change, [`Phase::Copying`] to [`Phase::Continuing`]: until then the
//! source owns the chats, from then on the target does.
//!
//! Proved for every order of steps, lost commands and repeats:
//! - The chats never may run on both servers, and the source runs again only
//!   when the move was given up before the switch ([`lemma_one_owner`]).
//! - The source is closed only once the target has continued
//!   ([`lemma_source_kept`]).
//! - A move that switched is never given up ([`next`], [`after_failure`]).
//! - A finished move left the chats able to run on exactly one server
//!   ([`lemma_finished`]).
//!
//! Assumed: each server stores its [`Source`] or [`Target`] before it acts on
//! it or answers, and an answer is only sent for a stored state.

use vstd::prelude::*;

verus! {

/// How long a step that fails is tried again before the move is given up.
pub const RETRY_FOR_MS: u64 = 600_000;

pub enum Phase {
    /// The target makes its sandbox while the chats keep working.
    Preparing,
    /// The source stops its chats.
    Pausing,
    /// Everything is copied while the source's chats stand still.
    Copying,
    /// Switched: the target owns the chats and is told to go on.
    Continuing,
    /// The target went on; the source's sandbox is closed.
    Closing,
    Moved,
    /// Given up: the source's chats go on and the target's copy is dropped.
    GoingBack,
    Cancelled,
}

pub enum Event {
    Prepared,
    Paused,
    /// The target has everything and checked it.
    Copied,
    Continued,
    Closed,
    /// The user cancelled, or a step can't be done.
    GivenUp,
    WentBack,
}

/// Whether the target owns the chats.
pub open spec fn switched_spec(phase: Phase) -> bool {
    phase == Phase::Continuing || phase == Phase::Closing || phase == Phase::Moved
}

#[allow(clippy::match_like_matches_macro)]
pub fn switched(phase: &Phase) -> (r: bool)
    ensures
        r == switched_spec(*phase),
{
    match phase {
        Phase::Continuing | Phase::Closing | Phase::Moved => true,
        _ => false,
    }
}

pub open spec fn given_up_spec(phase: Phase) -> bool {
    phase == Phase::GoingBack || phase == Phase::Cancelled
}

/// Whether nothing is left to do.
#[allow(clippy::match_like_matches_macro)]
pub fn finished(phase: &Phase) -> (r: bool)
    ensures
        r == (*phase == Phase::Moved || *phase == Phase::Cancelled),
{
    match phase {
        Phase::Moved | Phase::Cancelled => true,
        _ => false,
    }
}

pub open spec fn next_spec(phase: Phase, event: Event) -> Option<Phase> {
    match (phase, event) {
        (Phase::Preparing, Event::Prepared) => Some(Phase::Pausing),
        (Phase::Pausing, Event::Paused) => Some(Phase::Copying),
        (Phase::Copying, Event::Copied) => Some(Phase::Continuing),
        (Phase::Continuing, Event::Continued) => Some(Phase::Closing),
        (Phase::Closing, Event::Closed) => Some(Phase::Moved),
        (Phase::Preparing, Event::GivenUp) => Some(Phase::GoingBack),
        (Phase::Pausing, Event::GivenUp) => Some(Phase::GoingBack),
        (Phase::Copying, Event::GivenUp) => Some(Phase::GoingBack),
        (Phase::GoingBack, Event::WentBack) => Some(Phase::Cancelled),
        _ => None,
    }
}

/// The phase `event` leads to; `None` when it came too late or too early and
/// changes nothing.
pub fn next(phase: &Phase, event: &Event) -> (r: Option<Phase>)
    ensures
        r == next_spec(*phase, *event),
        switched_spec(*phase) && r.is_some() ==> switched_spec(r.unwrap()),
        given_up_spec(*phase) && r.is_some() ==> given_up_spec(r.unwrap()),
{
    match (phase, event) {
        (Phase::Preparing, Event::Prepared) => Some(Phase::Pausing),
        (Phase::Pausing, Event::Paused) => Some(Phase::Copying),
        (Phase::Copying, Event::Copied) => Some(Phase::Continuing),
        (Phase::Continuing, Event::Continued) => Some(Phase::Closing),
        (Phase::Closing, Event::Closed) => Some(Phase::Moved),
        (Phase::Preparing, Event::GivenUp) => Some(Phase::GoingBack),
        (Phase::Pausing, Event::GivenUp) => Some(Phase::GoingBack),
        (Phase::Copying, Event::GivenUp) => Some(Phase::GoingBack),
        (Phase::GoingBack, Event::WentBack) => Some(Phase::Cancelled),
        _ => None,
    }
}

pub enum AfterFailure {
    TryAgain,
    GiveUp,
}

/// What a failed step leads to: `refused` when trying again can't help,
/// `failing_ms` since it first failed.
pub fn after_failure(phase: &Phase, refused: bool, failing_ms: u64) -> (r: AfterFailure)
    ensures
        r == AfterFailure::GiveUp ==> next_spec(*phase, Event::GivenUp).is_some(),
        next_spec(*phase, Event::GivenUp).is_some() && (refused || failing_ms > RETRY_FOR_MS)
            ==> r == AfterFailure::GiveUp,
{
    match phase {
        Phase::Preparing | Phase::Pausing | Phase::Copying => {
            if refused || failing_ms > RETRY_FOR_MS {
                AfterFailure::GiveUp
            } else {
                AfterFailure::TryAgain
            }
        }
        _ => AfterFailure::TryAgain,
    }
}

/// What the source knows about a move.
pub enum Source {
    /// Not told to stop.
    Free,
    /// Its chats stand still.
    Held,
    /// The move was given up.
    Released,
    Closed,
}

pub enum SourceCommand {
    Hold,
    Release,
    Close,
}

pub open spec fn source_after_spec(state: Source, command: SourceCommand) -> Source {
    match (state, command) {
        (Source::Free, SourceCommand::Hold) => Source::Held,
        (Source::Free, SourceCommand::Release) => Source::Released,
        (Source::Held, SourceCommand::Release) => Source::Released,
        (Source::Held, SourceCommand::Close) => Source::Closed,
        _ => state,
    }
}

/// What the source stores when `command` arrives. One that comes late, such as
/// a hold after the release, changes nothing.
pub fn source_after(state: Source, command: &SourceCommand) -> (r: Source)
    ensures
        r == source_after_spec(state, *command),
{
    match (&state, command) {
        (Source::Free, SourceCommand::Hold) => Source::Held,
        (Source::Free, SourceCommand::Release) => Source::Released,
        (Source::Held, SourceCommand::Release) => Source::Released,
        (Source::Held, SourceCommand::Close) => Source::Closed,
        _ => state,
    }
}

pub open spec fn source_may_run_spec(state: Source) -> bool {
    state == Source::Free || state == Source::Released
}

/// Whether the source may run its chats.
#[allow(clippy::match_like_matches_macro)]
pub fn source_may_run(state: &Source) -> (r: bool)
    ensures
        r == source_may_run_spec(*state),
{
    match state {
        Source::Free | Source::Released => true,
        _ => false,
    }
}

/// What the target knows about a move.
pub enum Target {
    /// It has no checked copy yet.
    Empty,
    /// It has everything, and waits.
    Ready,
    /// The chats are its own.
    Running,
    Dropped,
}

pub enum TargetCommand {
    /// The copy, already checked.
    Take,
    Continue,
    Drop,
}

pub open spec fn target_after_spec(state: Target, command: TargetCommand) -> Target {
    match (state, command) {
        (Target::Empty, TargetCommand::Take) => Target::Ready,
        (Target::Ready, TargetCommand::Continue) => Target::Running,
        (Target::Empty, TargetCommand::Drop) => Target::Dropped,
        (Target::Ready, TargetCommand::Drop) => Target::Dropped,
        _ => state,
    }
}

/// What the target stores when `command` arrives; a late one changes nothing.
pub fn target_after(state: Target, command: &TargetCommand) -> (r: Target)
    ensures
        r == target_after_spec(state, *command),
{
    match (&state, command) {
        (Target::Empty, TargetCommand::Take) => Target::Ready,
        (Target::Ready, TargetCommand::Continue) => Target::Running,
        (Target::Empty, TargetCommand::Drop) => Target::Dropped,
        (Target::Ready, TargetCommand::Drop) => Target::Dropped,
        _ => state,
    }
}

/// Everything about a move that outlives a crash. `sent_*` and `heard_*` are
/// the commands and answers that were ever sent: each can arrive at any later
/// time, any number of times.
pub struct World {
    pub phase: Phase,
    pub source: Source,
    pub target: Target,
    pub sent_hold: bool,
    pub sent_release: bool,
    pub sent_close: bool,
    pub sent_take: bool,
    pub sent_continue: bool,
    pub sent_drop: bool,
    pub heard_held: bool,
    pub heard_ready: bool,
    pub heard_running: bool,
    pub heard_closed: bool,
    pub heard_released: bool,
    pub heard_dropped: bool,
}

pub enum Move {
    /// The project's server sends what its phase calls for.
    Send,
    /// A command that was sent arrives.
    AtSource(SourceCommand),
    AtTarget(TargetCommand),
    /// The servers answer with what they stored.
    Answers,
    /// The project's server stores what an event leads to.
    Store(Event),
}

pub open spec fn start() -> World {
    World {
        phase: Phase::Preparing,
        source: Source::Free,
        target: Target::Empty,
        sent_hold: false,
        sent_release: false,
        sent_close: false,
        sent_take: false,
        sent_continue: false,
        sent_drop: false,
        heard_held: false,
        heard_ready: false,
        heard_running: false,
        heard_closed: false,
        heard_released: false,
        heard_dropped: false,
    }
}

/// Whether the project's server has the answer an event stands for.
pub open spec fn heard(w: World, event: Event) -> bool {
    match event {
        Event::Prepared => true,
        Event::Paused => w.heard_held,
        Event::Copied => w.heard_ready,
        Event::Continued => w.heard_running,
        Event::Closed => w.heard_closed,
        Event::GivenUp => true,
        Event::WentBack => w.heard_released && w.heard_dropped,
    }
}

pub open spec fn arrives_at_source(w: World, command: SourceCommand) -> bool {
    match command {
        SourceCommand::Hold => w.sent_hold,
        SourceCommand::Release => w.sent_release,
        SourceCommand::Close => w.sent_close,
    }
}

pub open spec fn arrives_at_target(w: World, command: TargetCommand) -> bool {
    match command {
        TargetCommand::Take => w.sent_take,
        TargetCommand::Continue => w.sent_continue,
        TargetCommand::Drop => w.sent_drop,
    }
}

/// One thing that happens; one that can't happen now changes nothing.
pub open spec fn happen(w: World, what: Move) -> World {
    match what {
        Move::Send => World {
            sent_hold: w.sent_hold || w.phase == Phase::Pausing,
            sent_take: w.sent_take || w.phase == Phase::Copying,
            sent_continue: w.sent_continue || w.phase == Phase::Continuing,
            sent_close: w.sent_close || w.phase == Phase::Closing,
            sent_release: w.sent_release || w.phase == Phase::GoingBack,
            sent_drop: w.sent_drop || w.phase == Phase::GoingBack,
            ..w
        },
        Move::AtSource(command) => if arrives_at_source(w, command) {
            World { source: source_after_spec(w.source, command), ..w }
        } else {
            w
        },
        Move::AtTarget(command) => if arrives_at_target(w, command) {
            World { target: target_after_spec(w.target, command), ..w }
        } else {
            w
        },
        Move::Answers => World {
            heard_held: w.heard_held || w.source == Source::Held,
            heard_released: w.heard_released || w.source == Source::Released,
            heard_closed: w.heard_closed || w.source == Source::Closed,
            heard_ready: w.heard_ready || w.target == Target::Ready,
            heard_running: w.heard_running || w.target == Target::Running,
            heard_dropped: w.heard_dropped || w.target == Target::Dropped,
            ..w
        },
        Move::Store(event) => match next_spec(w.phase, event) {
            Some(phase) if heard(w, event) => World { phase, ..w },
            _ => w,
        },
    }
}

pub open spec fn run(moves: Seq<Move>) -> World
    decreases moves.len(),
{
    if moves.len() == 0 {
        start()
    } else {
        happen(run(moves.drop_last()), moves.last())
    }
}

/// What always holds, whatever happened so far.
pub open spec fn sound(w: World) -> bool {
    &&& w.sent_release || w.sent_drop ==> given_up_spec(w.phase)
    &&& w.sent_continue || w.sent_close ==> switched_spec(w.phase)
    &&& w.sent_close ==> w.phase == Phase::Closing || w.phase == Phase::Moved
    &&& w.source == Source::Released ==> w.sent_release
    &&& w.source == Source::Closed ==> w.sent_close
    &&& w.target == Target::Running ==> w.sent_continue
    &&& w.target == Target::Dropped ==> w.sent_drop
    &&& w.heard_held ==> w.source != Source::Free
    &&& w.heard_released ==> w.source == Source::Released
    &&& w.heard_closed ==> w.source == Source::Closed
    &&& w.heard_ready ==> w.target != Target::Empty
    &&& w.heard_running ==> w.target == Target::Running
    &&& w.heard_dropped ==> w.target == Target::Dropped
    &&& w.phase == Phase::Copying || switched_spec(w.phase) ==> w.heard_held
    &&& switched_spec(w.phase) ==> w.heard_ready
    &&& w.phase == Phase::Closing || w.phase == Phase::Moved ==> w.heard_running
    &&& w.phase == Phase::Moved ==> w.heard_closed
    &&& w.phase == Phase::Cancelled ==> w.heard_released && w.heard_dropped
}

pub proof fn lemma_sound(moves: Seq<Move>)
    ensures
        sound(run(moves)),
    decreases moves.len(),
{
    if moves.len() > 0 {
        lemma_sound(moves.drop_last());
    }
}

/// Never two owners: once the target runs the chats, the source can't, and
/// once the move switched, the source never can again.
pub proof fn lemma_one_owner(moves: Seq<Move>)
    ensures
        !(source_may_run_spec(run(moves).source) && run(moves).target == Target::Running),
        switched_spec(run(moves).phase) ==> !source_may_run_spec(run(moves).source),
        run(moves).source == Source::Released ==> given_up_spec(run(moves).phase),
{
    lemma_sound(moves);
}

/// The source's sandbox is closed only once the target runs the chats.
pub proof fn lemma_source_kept(moves: Seq<Move>)
    ensures
        run(moves).source == Source::Closed ==> run(moves).target == Target::Running,
{
    lemma_sound(moves);
}

/// Once finished, the chats can run on exactly one server.
pub proof fn lemma_finished(moves: Seq<Move>)
    ensures
        run(moves).phase == Phase::Moved ==> run(moves).target == Target::Running
            && !source_may_run_spec(run(moves).source),
        run(moves).phase == Phase::Cancelled ==> source_may_run_spec(run(moves).source)
            && run(moves).target == Target::Dropped,
{
    lemma_sound(moves);
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_move_goes_through_its_phases_in_order() {
        let mut phase = Phase::Preparing;
        for event in
            [Event::Prepared, Event::Paused, Event::Copied, Event::Continued, Event::Closed]
        {
            assert!(!finished(&phase));
            phase = next(&phase, &event).unwrap();
        }
        assert!(matches!(phase, Phase::Moved) && finished(&phase) && switched(&phase));
    }

    #[test]
    fn a_move_is_given_up_only_before_the_switch() {
        for phase in [Phase::Preparing, Phase::Pausing, Phase::Copying] {
            assert!(matches!(next(&phase, &Event::GivenUp), Some(Phase::GoingBack)));
            assert!(matches!(after_failure(&phase, true, 0), AfterFailure::GiveUp));
            assert!(matches!(after_failure(&phase, false, 0), AfterFailure::TryAgain));
            let late = after_failure(&phase, false, RETRY_FOR_MS + 1);
            assert!(matches!(late, AfterFailure::GiveUp));
        }
        for phase in [Phase::Continuing, Phase::Closing, Phase::GoingBack] {
            assert!(next(&phase, &Event::GivenUp).is_none());
            assert!(matches!(after_failure(&phase, true, u64::MAX), AfterFailure::TryAgain));
        }
    }

    #[test]
    fn late_commands_change_nothing() {
        let released = source_after(Source::Held, &SourceCommand::Release);
        assert!(source_may_run(&released));
        assert!(matches!(source_after(released, &SourceCommand::Hold), Source::Released));
        assert!(!source_may_run(&source_after(Source::Free, &SourceCommand::Hold)));
        assert!(matches!(source_after(Source::Free, &SourceCommand::Close), Source::Free));
        let dropped = target_after(Target::Ready, &TargetCommand::Drop);
        assert!(matches!(target_after(dropped, &TargetCommand::Continue), Target::Dropped));
        assert!(matches!(target_after(Target::Empty, &TargetCommand::Continue), Target::Empty));
        assert!(matches!(target_after(Target::Running, &TargetCommand::Drop), Target::Running));
    }
}
