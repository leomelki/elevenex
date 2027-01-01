//! Everything here uses real repositories and the installed Git. Only what runs
//! in a checkout is played by the test.

mod crashes;
mod creating;
mod finding;
mod finishing;
mod folders;
mod git;
mod lists;
mod pool;
mod projects;
mod recovery;
mod shapes;
mod starts;
mod timings;
mod world;

pub(crate) use world::Stops;
