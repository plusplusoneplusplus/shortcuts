//! Carries a stored plan forward: looks at its parts, does what
//! [`next_steps`] says, and asks a part's thread for what only it can do.
//!
//! What was done is stored after each step, and each step may be done again,
//! so a stop at any point only means that the next pass goes on from there.

use std::future::Future;

use super::moves::Moved;
use super::plans::{Asked, Plan, PlanPart, Pushed};
use super::{
    held, next_steps, part_states, Base, Checks, OpenPart, Part, PartPullRequest, PartState,
    Progress, Step,
};

/// How often in a row a thread is asked for the same thing before its part is
/// stuck.
const MAX_ASKS: u32 = 3;

/// A part's thread as it is now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Thread {
    /// Not made yet, or not known to be.
    Missing,
    /// Its sandbox is still being prepared.
    Preparing,
    /// It can't work any more, for this reason.
    Failed(String),
    Ready(Sandbox),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sandbox {
    /// The thread works, has messages waiting, or waits for the user.
    pub busy: bool,
    /// The part's branch, and the commit it started from.
    pub branch: String,
    pub base: String,
    pub pull_request: Option<SeenPullRequest>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SeenPullRequest {
    pub url: String,
    pub state: PullRequestState,
    pub draft: bool,
    /// The branch it points at.
    pub target: String,
    pub head: String,
    pub checks: Checks,
    pub conflicts: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PullRequestState {
    Open,
    Merged,
    Closed,
}

type Done<T> = Result<T, String>;

/// What the runner needs of the server.
pub trait Host: Sync {
    fn look(&self, thread: &str) -> impl Future<Output = Done<Thread>> + Send;
    /// Stores a change of a part; an error when it is no longer stored as
    /// `was`.
    fn change(
        &self,
        was: &PlanPart,
        change: impl FnOnce(&mut PlanPart) + Send + 'static,
    ) -> impl Future<Output = Done<()>> + Send;
    fn new_thread_id(&self) -> String;
    /// Starts the thread with this id on a new branch from `from`. Asked again
    /// with the same id it makes no second one.
    fn start(
        &self,
        part: &PlanPart,
        thread: &str,
        from: &str,
    ) -> impl Future<Output = Done<()>> + Send;
    /// Gives the thread a message to work on.
    fn tell(&self, thread: &str, message: String) -> impl Future<Output = Done<()>> + Send;
    fn retarget(&self, url: &str, to: &str) -> impl Future<Output = Done<()>> + Send;
    /// [`move_commits`](super::moves::move_commits) in the thread's sandbox,
    /// while no turn can start there.
    fn move_commits(
        &self,
        thread: &str,
        onto: &str,
        own_from: &str,
    ) -> impl Future<Output = Done<Moved>> + Send;
    /// Squash merges the pull request, if its tip is still `head`.
    fn merge(&self, url: &str, head: &str) -> impl Future<Output = Done<()>> + Send;
}

/// What a pass did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Pass {
    /// Something was done, so another pass may find more to do.
    pub acted: bool,
    /// What failed; the next pass tries it again.
    pub errors: Vec<String>,
}

/// One pass over `plan`, as it was just read. Only one may run at a time.
pub async fn advance(mut plan: Plan, host: &impl Host) -> Done<Pass> {
    let mut threads = Vec::new();
    for part in &mut plan.parts {
        threads.push(look(part, host).await?);
    }
    let parts: Vec<Part> =
        plan.parts.iter().zip(&threads).map(|(part, thread)| fact(&plan, part, thread)).collect();
    let steps = next_steps(&parts);
    for (part, state) in plan.parts.iter_mut().zip(part_states(&parts)) {
        if part.state != state {
            host.change(part, move |part| part.state = state).await?;
            part.state = state;
        }
    }

    let mut pass = Pass::default();
    for (index, part) in plan.parts.iter().enumerate() {
        let Thread::Ready(sandbox) = &threads[index] else { continue };
        let has_step = steps.iter().any(|step| part_of(step) == part.id);
        if part.merged || sandbox.busy || has_step || held(&parts, &parts[index]) {
            continue;
        }
        let wanted = match &sandbox.pull_request {
            None => Some(NO_PULL_REQUEST),
            Some(pr) if pr.conflicts && pr.target == plan.main_branch => Some(CONFLICTS),
            Some(pr) if pr.checks == Checks::Failed => Some(FAILED_CHECKS),
            Some(pr) if pr.draft => Some(DRAFT),
            Some(_) => None,
        };
        if let Some((about, message)) = wanted {
            let target = branch_of(&plan, part.builds_on_now(&plan));
            let done = match target {
                Ok(target) => ask(part, about, message.replace("{target}", target), host).await,
                Err(error) => Err(error),
            };
            pass.note(part, done);
        }
    }
    for step in &steps {
        let index = plan.parts.iter().position(|part| part.id == part_of(step));
        let Some(index) = index else { continue };
        let part = &plan.parts[index];
        let done = carry_out(step, &plan, part, &threads[index], host).await;
        pass.note(part, done);
    }
    Ok(pass)
}

impl Pass {
    fn note(&mut self, part: &PlanPart, done: Done<()>) {
        match done {
            Ok(()) => self.acted = true,
            Err(error) => self.errors.push(format!("{}: {error}", part.title)),
        }
    }
}

impl PlanPart {
    /// The part below it until that has merged.
    fn builds_on_now<'a>(&'a self, plan: &Plan) -> Option<&'a str> {
        let below = self.builds_on.as_deref()?;
        plan.parts.iter().any(|part| part.id == below && !part.merged).then_some(below)
    }
}

/// Reads the part's thread, and stores what is new about the part.
async fn look(part: &mut PlanPart, host: &impl Host) -> Done<Thread> {
    let mut thread = match part.thread.as_deref().filter(|_| !part.merged) {
        Some(thread) => host.look(thread).await?,
        None => return Ok(Thread::Missing),
    };
    let mut seen = part.clone();
    seen.lost = false;
    if let (Thread::Ready(sandbox), Some(pushed)) = (&mut thread, &part.pushed) {
        match &mut sandbox.pull_request {
            // Its checks and conflicts are those of the old commit.
            Some(pr) if pr.state == PullRequestState::Open && pr.head == pushed.before => {
                pr.head.clone_from(&pushed.head);
                (pr.checks, pr.conflicts) = (Checks::Pending, false);
            }
            _ => seen.pushed = None,
        }
    }
    match &thread {
        Thread::Failed(reason) => {
            seen.stuck.get_or_insert_with(|| reason.clone());
            seen.lost = true;
        }
        Thread::Ready(sandbox) => {
            seen.pull_request = sandbox.pull_request.as_ref().map(|pr| pr.url.clone());
            seen.branch = Some(sandbox.branch.clone());
            seen.own_from.get_or_insert_with(|| sandbox.base.clone());
            seen.merged = sandbox
                .pull_request
                .as_ref()
                .is_some_and(|pr| pr.state == PullRequestState::Merged);
        }
        // It was there before, so it must not be made again.
        Thread::Missing if part.branch.is_some() => {
            seen.stuck.get_or_insert_with(|| "Its thread was deleted.".into());
            seen.lost = true;
        }
        Thread::Missing | Thread::Preparing => {}
    }
    if seen != *part {
        let now = seen.clone();
        host.change(part, move |part| *part = now).await?;
        *part = seen;
    }
    Ok(thread)
}

fn base(part: Option<&str>) -> Base {
    part.map_or(Base::Main, |id| Base::Part(id.to_owned()))
}

/// What the rules are told about a part.
fn fact(plan: &Plan, part: &PlanPart, thread: &Thread) -> Part {
    let open = |busy, pull_request| {
        Progress::Open(OpenPart {
            busy,
            stuck: part.stuck.is_some(),
            sits_on: base(part.sits_on.as_deref()),
            own_from: part.own_from.clone().unwrap_or_default(),
            pull_request,
        })
    };
    let progress = match thread {
        _ if part.merged => Progress::Merged,
        Thread::Missing if part.stuck.is_none() => Progress::NotStarted,
        Thread::Missing | Thread::Preparing | Thread::Failed(_) => open(true, None),
        Thread::Ready(sandbox) => {
            let pull_request = sandbox.pull_request.as_ref().map(|pr| PartPullRequest {
                target: target(plan, &pr.target),
                head: pr.head.clone(),
                // A draft can't merge, so it is as if its checks still ran.
                checks: match pr.checks {
                    Checks::Passed if pr.draft => Checks::Pending,
                    checks => checks,
                },
                conflicts: pr.conflicts,
                closed: pr.state == PullRequestState::Closed,
            });
            open(sandbox.busy, pull_request)
        }
    };
    Part { id: part.id.clone(), builds_on: part.builds_on.clone(), progress }
}

/// The base a target branch is. One that is no part's differs from every base
/// a part can want, so the pull request is retargeted.
fn target(plan: &Plan, branch: &str) -> Base {
    if branch == plan.main_branch {
        return Base::Main;
    }
    let part = plan.parts.iter().find(|part| part.branch.as_deref() == Some(branch));
    Base::Part(part.map_or_else(|| format!("branch {branch}"), |part| part.id.clone()))
}

fn branch_of<'a>(plan: &'a Plan, part: Option<&str>) -> Done<&'a str> {
    let Some(id) = part else { return Ok(&plan.main_branch) };
    let part = plan.parts.iter().find(|part| part.id == id);
    part.and_then(|part| part.branch.as_deref())
        .ok_or_else(|| format!("part \"{id}\" has no branch yet"))
}

fn part_of(step: &Step) -> &str {
    match step {
        Step::Start { part, .. }
        | Step::Retarget { part, .. }
        | Step::Move { part, .. }
        | Step::Merge { part, .. } => part,
    }
}

async fn carry_out(
    step: &Step,
    plan: &Plan,
    part: &PlanPart,
    thread: &Thread,
    host: &impl Host,
) -> Done<()> {
    let id_of = |base: &Base| match base {
        Base::Main => None,
        Base::Part(id) => Some(id.clone()),
    };
    if let Step::Start { from, .. } = step {
        let from = id_of(from);
        let branch = branch_of(plan, from.as_deref())?;
        let thread = part.thread.clone().unwrap_or_else(|| host.new_thread_id());
        let stored = thread.clone();
        host.change(part, move |part| {
            (part.thread, part.sits_on) = (Some(stored), from);
        })
        .await?;
        return host.start(part, &thread, branch).await;
    }
    let Thread::Ready(sandbox) = thread else { return Err("its sandbox is not ready".into()) };
    let url = sandbox.pull_request.as_ref().map(|pr| pr.url.as_str());
    let url = || url.ok_or("it has no pull request");
    match step {
        Step::Start { .. } => Ok(()),
        Step::Retarget { to, .. } => {
            host.retarget(url()?, branch_of(plan, id_of(to).as_deref())?).await
        }
        Step::Merge { head, .. } => {
            // Not once the user has stopped the plan.
            host.change(part, |_| {}).await?;
            host.merge(url()?, head).await
        }
        Step::Move { onto, own_from, .. } => {
            let onto = id_of(onto);
            let branch = branch_of(plan, onto.as_deref())?;
            let thread = part.thread.as_deref().ok_or("it has no thread")?;
            let moved = host.move_commits(thread, branch, own_from).await?;
            if let Moved::Done { own_from, head } = moved {
                let before = sandbox.pull_request.as_ref().map(|pr| pr.head.clone());
                let pushed = before.filter(|before| *before != head);
                let pushed = pushed.map(|before| Pushed { before, head });
                let change = move |part: &mut PlanPart| {
                    (part.sits_on, part.own_from, part.asked) = (onto, Some(own_from), None);
                    part.pushed = pushed;
                };
                return host.change(part, change).await;
            }
            let (about, message) = move_request(&moved, &sandbox.branch, branch, own_from);
            ask(part, about, message, host).await
        }
    }
}

const NO_PULL_REQUEST: (&str, &str) = (
    "open its pull request",
    "This part has no pull request yet. Finish the work, commit and push it, and open its \
     pull request against {target}. If you can't, say what stops you.",
);
const CONFLICTS: (&str, &str) = (
    "resolve its conflicts",
    "Your pull request conflicts with {target}. Bring {target} into your branch, resolve the \
     conflicts, run the tests that cover them, and push. Don't merge any other branch.",
);
const FAILED_CHECKS: (&str, &str) = (
    "fix its failed checks",
    "Checks of your pull request failed. Find the cause, fix it and push. Don't skip or turn \
     off a check.",
);
const DRAFT: (&str, &str) = (
    "mark its pull request ready for review",
    "Your pull request is still a draft, so it can't merge. Finish what is missing and mark it \
     ready for review. If you can't, say what stops you.",
);

/// What the thread is asked when its commits could not be moved for it.
fn move_request(moved: &Moved, branch: &str, onto: &str, own_from: &str) -> (&'static str, String) {
    let why = match moved {
        Moved::Done { .. } => unreachable!("a finished move asks for nothing"),
        Moved::Uncommitted => {
            let message = "This branch has to move onto a newer base, but the checkout has \
                           changes that are not committed. Commit and push them, or drop them.";
            return ("commit its changes", message.into());
        }
        Moved::PushedByOthers => {
            let message = format!(
                "This branch has to move onto a newer base, but {branch} on the remote has \
                 commits that yours lacks. If you rewrote the branch yourself, push it with \
                 --force-with-lease. If someone else pushed, bring their commits in and push."
            );
            return ("bring its branch in line with the remote", message);
        }
        Moved::Conflict { files } => format!("your commits conflict in {}", files.join(", ")),
        Moved::HasMerges => "your branch has merge commits".into(),
        Moved::Rewritten => "your branch was rewritten".into(),
    };
    let message = format!(
        "This branch has to move onto the newest {onto}, but {why}. Put only your own commits \
         (those after {own_from}) on it: fetch it, then git rebase --onto origin/{onto} \
         {own_from}. Resolve the conflicts, run the tests that cover them, and push with \
         --force-with-lease. Don't merge {onto} into your branch."
    );
    ("move its commits onto the newer base", message)
}

/// Asks the thread, or gives up when it was asked too often.
async fn ask(part: &PlanPart, about: &str, message: String, host: &impl Host) -> Done<()> {
    let thread = part.thread.as_deref().ok_or("it has no thread")?;
    let before = part.asked.as_ref().filter(|asked| asked.about == about);
    let times = before.map_or(0, |asked| asked.times);
    if times >= MAX_ASKS {
        let reason = format!("Its thread was asked {times} times to {about}, and it still hasn't.");
        let stuck = move |part: &mut PlanPart| {
            (part.stuck, part.state) = (Some(reason), PartState::Stuck);
        };
        return host.change(part, stuck).await;
    }
    // Counted first: a message that can't be sent must not be retried forever.
    let asked = Asked { about: about.to_owned(), times: times + 1 };
    host.change(part, move |part| part.asked = Some(asked)).await?;
    host.tell(thread, message).await
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::super::plans::Plans;
    use super::*;
    use crate::sqlite::Database;

    /// A server whose threads do what a test says, with a real plan store.
    struct Fake {
        plans: Plans,
        threads: Mutex<HashMap<String, Thread>>,
        log: Mutex<Vec<String>>,
        moved: Mutex<Moved>,
        down: Mutex<bool>,
    }

    fn part(id: &str, builds_on: Option<&str>) -> PlanPart {
        let (title, brief) = (id.to_uppercase(), format!("Do {id}"));
        PlanPart {
            id: id.into(),
            title,
            brief,
            builds_on: builds_on.map(Into::into),
            ..PlanPart::default()
        }
    }

    fn done(own_from: &str) -> Moved {
        Moved::Done { own_from: own_from.into(), head: "new".into() }
    }

    impl Fake {
        /// a, and b on a.
        fn new() -> Self {
            let plans = Plans::new(Database::open(":memory:", false).unwrap()).unwrap();
            let plan = Plan {
                id: "p".into(),
                title: "Big".into(),
                repo_url: "https://github.com/acme/app".into(),
                main_branch: "main".into(),
                parts: vec![part("a", None), part("b", Some("a"))],
                chat: Some("chat".into()),
                told: None,
                times_told: 0,
            };
            plans.add("project", &plan, 1).unwrap();
            Fake {
                plans,
                threads: Mutex::default(),
                log: Mutex::default(),
                moved: Mutex::new(done("a2")),
                down: Mutex::new(false),
            }
        }

        fn part(&self, id: &str) -> PlanPart {
            let plan = self.plans.get("project", "p").unwrap().unwrap();
            plan.parts.into_iter().find(|part| part.id == id).unwrap()
        }

        /// What `id`'s thread has: its branch is `id`-branch.
        fn set(&self, id: &str, base: &str, pr: Option<(&str, &str, Checks)>) {
            let pull_request = pr.map(|(target, head, checks)| SeenPullRequest {
                url: format!("pr-{id}"),
                state: PullRequestState::Open,
                draft: false,
                target: target.into(),
                head: head.into(),
                checks,
                conflicts: false,
            });
            let sandbox = Sandbox {
                busy: false,
                branch: format!("{id}-branch"),
                base: base.into(),
                pull_request,
            };
            let thread = self.part(id).thread.unwrap();
            self.threads.lock().unwrap().insert(thread, Thread::Ready(sandbox));
        }

        fn with(&self, id: &str, change: impl FnOnce(&mut Sandbox)) {
            let thread = self.part(id).thread.unwrap();
            match self.threads.lock().unwrap().get_mut(&thread) {
                Some(Thread::Ready(sandbox)) => change(sandbox),
                other => panic!("{other:?}"),
            }
        }

        fn merged(&self, id: &str) {
            self.with(id, |sandbox| {
                sandbox.pull_request.as_mut().unwrap().state = PullRequestState::Merged;
            });
        }

        /// What one pass does.
        async fn pass(&self) -> Vec<String> {
            let plan = self.plans.get("project", "p").unwrap().unwrap();
            let pass = advance(plan, self).await.unwrap();
            assert_eq!(pass.errors, Vec::<String>::new());
            let log = std::mem::take(&mut *self.log.lock().unwrap());
            assert!(pass.acted || log.is_empty());
            log
        }

        fn say(&self, line: String) -> Done<()> {
            self.log.lock().unwrap().push(line);
            Ok(())
        }
    }

    impl Host for Fake {
        async fn look(&self, thread: &str) -> Done<Thread> {
            Ok(self.threads.lock().unwrap().get(thread).cloned().unwrap_or(Thread::Missing))
        }

        async fn change(
            &self,
            was: &PlanPart,
            change: impl FnOnce(&mut PlanPart) + Send + 'static,
        ) -> Done<()> {
            self.plans.change_part("project", "p", was, 2, change)
        }

        fn new_thread_id(&self) -> String {
            format!("t{}", self.threads.lock().unwrap().len())
        }

        async fn start(&self, part: &PlanPart, thread: &str, from: &str) -> Done<()> {
            // Stored first, so a stop here can't lead to a second thread.
            assert_eq!(self.part(&part.id).thread.as_deref(), Some(thread));
            if *self.down.lock().unwrap() {
                return Err("no answer".into());
            }
            self.threads.lock().unwrap().insert(thread.into(), Thread::Preparing);
            self.say(format!("start {} as {thread} from {from}", part.id))
        }

        async fn tell(&self, thread: &str, message: String) -> Done<()> {
            self.say(format!("tell {thread}: {message}"))
        }

        async fn retarget(&self, url: &str, to: &str) -> Done<()> {
            self.say(format!("retarget {url} to {to}"))
        }

        async fn move_commits(&self, thread: &str, onto: &str, own_from: &str) -> Done<Moved> {
            self.say(format!("move {thread} after {own_from} onto {onto}"))?;
            Ok(self.moved.lock().unwrap().clone())
        }

        async fn merge(&self, url: &str, head: &str) -> Done<()> {
            self.say(format!("merge {url} at {head}"))
        }
    }

    use Checks::{Failed, Passed, Pending};

    #[tokio::test]
    async fn carries_two_parts_from_start_to_merge() {
        let f = Fake::new();
        assert_eq!(f.pass().await, ["start a as t0 from main"]);
        assert_eq!(f.pass().await, [""; 0], "it is being prepared");
        f.set("a", "m1", Some(("main", "a1", Pending)));
        assert_eq!(f.pass().await, ["start b as t1 from a-branch"]);
        f.set("b", "a1", Some(("a-branch", "b1", Passed)));
        assert_eq!(f.pass().await, [""; 0]);
        assert_eq!(f.part("b").sits_on.as_deref(), Some("a"));

        // The lower part changes, so the upper one follows.
        f.set("a", "m1", Some(("main", "a2", Pending)));
        assert_eq!(f.pass().await, ["move t1 after a1 onto a-branch"]);
        assert_eq!(f.part("b").own_from.as_deref(), Some("a2"));
        f.set("a", "m1", Some(("main", "a2", Passed)));
        f.set("b", "a1", Some(("a-branch", "b2", Passed)));
        assert_eq!(f.pass().await, ["merge pr-a at a2"]);

        f.merged("a");
        assert_eq!(f.pass().await, ["retarget pr-b to main"]);
        assert!(f.part("a").merged);
        *f.moved.lock().unwrap() = done("m2");
        f.set("b", "a1", Some(("main", "b2", Passed)));
        assert_eq!(f.pass().await, ["move t1 after a2 onto main"]);
        assert_eq!((f.part("b").sits_on, f.part("b").own_from), (None, Some("m2".into())));
        f.set("b", "a1", Some(("main", "b3", Pending)));
        assert_eq!(f.pass().await, [""; 0]);
        f.set("b", "a1", Some(("main", "b3", Passed)));
        assert_eq!(f.pass().await, ["merge pr-b at b3"]);
        f.merged("b");
        assert_eq!(f.pass().await, [""; 0]);
        assert!(f.part("b").merged);
    }

    #[tokio::test]
    async fn the_old_commit_does_not_count_after_a_push() {
        let f = Fake::new();
        f.pass().await;
        f.set("a", "m1", Some(("main", "a1", Pending)));
        f.pass().await;
        f.set("b", "a1", Some(("a-branch", "b1", Passed)));
        f.pass().await;
        f.merged("a");
        f.set("b", "a1", Some(("main", "b1", Passed)));
        *f.moved.lock().unwrap() = Moved::Done { own_from: "m2".into(), head: "b2".into() };
        assert_eq!(f.pass().await, ["move t1 after a1 onto main"]);

        // GitHub still shows the old commit: passed, or in conflict with main.
        assert_eq!(f.pass().await, [""; 0]);
        f.with("b", |sandbox| sandbox.pull_request.as_mut().unwrap().conflicts = true);
        assert_eq!(f.pass().await, [""; 0]);
        // A conflict of the new one counts.
        f.with("b", |sandbox| sandbox.pull_request.as_mut().unwrap().head = "b2".into());
        let log = f.pass().await;
        assert!(log[0].starts_with("tell t1: Your pull request conflicts with main"), "{log:?}");
        assert_eq!(f.part("b").pushed, None);
        f.set("b", "a1", Some(("main", "b2", Passed)));
        assert_eq!(f.pass().await, ["merge pr-b at b2"]);
    }

    #[test]
    fn the_chat_hears_of_stuck_parts_and_of_the_end() {
        let f = Fake::new();
        let plan = || f.plans.get("project", "p").unwrap().unwrap();
        assert_eq!(plan().news(), None);
        let stuck = |part: &mut PlanPart| part.stuck = Some("It is lost.".into());
        f.plans.change_part("project", "p", &f.part("b"), 2, stuck).unwrap();
        let news = plan().news();
        assert!(news.as_ref().unwrap().ends_with("page.\n\n- B: It is lost."), "{news:?}");
        f.plans.told("project", "p", news.clone(), 3).unwrap();
        assert_eq!((plan().told, plan().times_told), (news, 1));
        f.plans.try_again("project", "p", "b", 4).unwrap();
        f.plans.told("project", "p", plan().news(), 5).unwrap();
        assert_eq!((plan().told, plan().times_told), (None, 1));
        for id in ["a", "b"] {
            let merged = move |part: &mut PlanPart| {
                (part.merged, part.pull_request) = (true, Some(format!("pr-{id}")));
            };
            f.plans.change_part("project", "p", &f.part(id), 6, merged).unwrap();
        }
        let end = "All 2 linked pull requests of \"Big\" have merged into main:\n\n- [A](pr-a)\n- [B](pr-b)";
        assert_eq!(plan().news().as_deref(), Some(end));
    }

    #[tokio::test]
    async fn a_start_without_an_answer_is_repeated_with_the_same_thread() {
        let f = Fake::new();
        *f.down.lock().unwrap() = true;
        let plan = f.plans.get("project", "p").unwrap().unwrap();
        let pass = advance(plan, &f).await.unwrap();
        assert_eq!(pass, Pass { acted: false, errors: vec!["A: no answer".into()] });
        // Another thread since then, so a new id would differ.
        f.threads.lock().unwrap().insert("other".into(), Thread::Preparing);
        *f.down.lock().unwrap() = false;
        assert_eq!(f.pass().await, ["start a as t0 from main"]);
    }

    #[tokio::test]
    async fn a_thread_is_asked_three_times_and_then_its_part_is_stuck() {
        let f = Fake::new();
        f.pass().await;
        f.set("a", "m1", None);
        for _ in 0..3 {
            let log = f.pass().await;
            assert!(log[0].starts_with("tell t0: This part has no pull request"), "{log:?}");
            assert!(log[0].contains("against main."), "{log:?}");
        }
        assert_eq!(f.pass().await, [""; 0]);
        let stuck = "Its thread was asked 3 times to open its pull request, and it still hasn't.";
        assert_eq!(f.part("a").stuck.as_deref(), Some(stuck));
        assert_eq!(f.pass().await, [""; 0], "it waits for the user");
        assert_eq!(f.part("a").state, PartState::Stuck);

        f.plans.try_again("project", "p", "a", 3).unwrap();
        assert_eq!((f.part("a").stuck, f.part("a").state), (None, PartState::Working));
        assert!(f.pass().await[0].starts_with("tell t0: "), "the same thread is asked again");
    }

    #[tokio::test]
    async fn a_thread_fixes_its_checks_conflicts_and_moves() {
        let f = Fake::new();
        f.pass().await;
        f.set("a", "m1", Some(("main", "a1", Failed)));
        let log = f.pass().await;
        assert!(log[0].starts_with("tell t0: Checks of your pull request failed"), "{log:?}");
        assert_eq!(log[1], "start b as t1 from a-branch");
        f.with("a", |sandbox| sandbox.pull_request.as_mut().unwrap().conflicts = true);
        let log = f.pass().await;
        assert!(log[0].starts_with("tell t0: Your pull request conflicts with main"), "{log:?}");
        assert_eq!(f.part("a").asked.unwrap().times, 1, "it is another request");
        f.with("a", |sandbox| sandbox.busy = true);
        assert_eq!(f.pass().await, [""; 0], "it works on it");

        f.set("a", "m1", Some(("main", "a2", Pending)));
        f.set("b", "a1", Some(("a-branch", "b1", Passed)));
        *f.moved.lock().unwrap() = Moved::Conflict { files: vec!["x.rs".into()] };
        let log = f.pass().await;
        assert!(log[1].contains("your commits conflict in x.rs"), "{log:?}");
        assert!(log[1].contains("git rebase --onto origin/a-branch a1"), "{log:?}");
        assert_eq!(f.part("b").own_from.as_deref(), Some("a1"));
        // Once its thread has done it, the move only takes note.
        *f.moved.lock().unwrap() = done("a2");
        f.pass().await;
        assert_eq!((f.part("b").own_from, f.part("b").asked), (Some("a2".into()), None));
    }

    #[tokio::test]
    async fn a_lost_or_closed_part_stops_what_builds_on_it() {
        let f = Fake::new();
        f.pass().await;
        f.set("a", "m1", Some(("main", "a1", Passed)));
        f.with("a", |sandbox| {
            sandbox.pull_request.as_mut().unwrap().state = PullRequestState::Closed;
        });
        assert_eq!(f.pass().await, [""; 0]);
        assert_eq!(f.part("a").pull_request.as_deref(), Some("pr-a"));
        assert_eq!(f.part("a").stuck_reason(), Some("Its pull request was closed."));
        let gone = Thread::Failed("The sandbox was removed".into());
        f.threads.lock().unwrap().insert("t0".into(), gone);
        assert_eq!(f.pass().await, [""; 0]);
        assert_eq!(f.part("a").stuck.as_deref(), Some("The sandbox was removed"));
        assert_eq!(f.part("b").state, PartState::Waiting);

        // Its thread is lost, so it goes on with a new one.
        f.plans.try_again("project", "p", "a", 3).unwrap();
        assert_eq!(f.part("a"), part("a", None));
        assert_eq!(f.pass().await, ["start a as t1 from main"]);
    }

    #[tokio::test]
    async fn a_draft_is_not_merged_but_its_thread_is_asked() {
        let f = Fake::new();
        f.pass().await;
        f.set("a", "m1", Some(("main", "a1", Passed)));
        f.with("a", |sandbox| sandbox.pull_request.as_mut().unwrap().draft = true);
        let log = f.pass().await;
        assert!(log[0].starts_with("tell t0: Your pull request is still a draft"), "{log:?}");
        assert_eq!(log[1..], ["start b as t1 from a-branch"]);
    }

    #[tokio::test]
    async fn a_deleted_thread_is_not_started_again() {
        let f = Fake::new();
        f.pass().await;
        f.set("a", "m1", None);
        f.pass().await;
        f.threads.lock().unwrap().remove("t0");
        assert_eq!(f.pass().await, [""; 0]);
        assert_eq!(f.part("a").stuck.as_deref(), Some("Its thread was deleted."));
    }

    #[test]
    fn only_a_plan_that_holds_is_stored() {
        let f = Fake::new();
        let plan = f.plans.get("project", "p").unwrap().unwrap();
        assert_eq!(f.plans.list("project").unwrap(), std::slice::from_ref(&plan));
        assert_eq!(f.plans.projects().unwrap(), ["project"]);
        assert_eq!(f.plans.add("project", &plan, 1).unwrap_err(), "There is already a plan p");
        let empty = Plan { id: "q".into(), parts: vec![], ..plan };
        assert_eq!(f.plans.add("project", &empty, 1).unwrap_err(), "The plan has no parts");
        let missing = f.plans.try_again("project", "p", "z", 1);
        assert_eq!(missing.unwrap_err(), "The plan has no part z");
    }

    #[tokio::test]
    async fn what_the_user_did_during_a_pass_counts() {
        let f = Fake::new();
        f.pass().await;
        f.set("a", "m1", Some(("main", "a1", Passed)));
        let plan = || f.plans.get("project", "p").unwrap();
        let before = plan().unwrap();
        // A part that is not stuck has nothing to try again.
        f.plans.try_again("project", "p", "a", 3).unwrap();
        assert_eq!(plan().unwrap(), before);
        let change = |part: &mut PlanPart| part.stuck = Some("No".into());
        f.plans.change_part("project", "p", &before.parts[0], 3, change).unwrap();
        let late = advance(before.clone(), &f).await.unwrap_err();
        assert_eq!(late, "It was changed in the meantime");

        f.plans.remove("project", "p").unwrap();
        assert_eq!(plan(), None);
        assert_eq!(advance(before, &f).await.unwrap_err(), "The plan was stopped");
        assert_eq!(f.log.lock().unwrap().len(), 0, "nothing was merged");
    }
}
