//! Moving a project thread's sandbox to another server, with its chats.
//!
//! The project's server runs the move: the target prepares a sandbox while the
//! chats keep working, the source stops them, everything is copied and checked,
//! one stored change makes the target the owner, and the chats go on there.
//! Until that change the move can be given up, and the source goes on with
//! files that were never touched. Which server owns the chats, and when a move
//! may be given up, is decided and proved in `coc-api-core`'s `thread_move`.
//!
//! [`records`] keeps the moves, [`runner`] carries one forward, and
//! [`checkout`] packs a sandbox's commits and changes and puts them back;
//! [`sessions`] does the same for a chat's AI session. [`parcel`] puts it all
//! in the one file that travels, [`sides`] is what each end stores, and [`halts`]
//! is what the move cuts off in the chats, so that they can go on.

pub mod checkout;
pub mod halts;
pub mod parcel;
pub mod records;
pub mod runner;
pub mod sessions;
pub mod sides;
