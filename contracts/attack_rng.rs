//! Shared by the random attack tests of every contract (each `src/attack.rs`).
//!
//! `ATTACK_STEPS=5000 cargo test attack` runs longer attacks; `ATTACK_SEED=123` runs other ones.
//! A failure prints the seed and the step, and the same two always replay the same attack.
extern crate std;
use std::string::String;

pub struct Rng(u64);

#[allow(dead_code)] // not every contract needs every helper
impl Rng {
    /// Run number `run`, moved on by `ATTACK_SEED`.
    pub fn for_run(run: u64) -> (u64, Rng) {
        let seed = run + var("ATTACK_SEED").unwrap_or(0) * 1_000;
        (seed, Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0x5EED))
    }

    /// splitmix64
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// 0 to n - 1
    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    /// True once in `n` times.
    pub fn one_in(&mut self, n: u64) -> bool {
        self.below(n) == 0
    }

    pub fn pick<T: Clone>(&mut self, from: &[T]) -> T {
        from[self.below(from.len() as u64) as usize].clone()
    }

    /// An amount an attacker would try: around `edge` by a unit or two, part of it, dust, or nonsense.
    pub fn amount(&mut self, edge: i128) -> i128 {
        match self.below(20) {
            0..=6 => edge.saturating_add(self.below(5) as i128 - 2),
            7..=14 => (edge / 1_000).saturating_mul(1 + self.below(1_000) as i128).saturating_add(self.below(9) as i128),
            15 | 16 => 1 + self.below(9) as i128,
            17 => edge.saturating_mul(2 + self.below(50) as i128),
            18 => 0,
            _ => self.pick(&[-1, i128::MIN, i128::MAX, i128::MAX - 1, 1i128 << 100]),
        }
    }
}

#[allow(dead_code)]
pub fn var(name: &str) -> Option<u64> {
    std::env::var(name).ok()?.parse().ok()
}

pub fn steps(default: u64) -> u64 {
    var("ATTACK_STEPS").unwrap_or(default)
}

/// Prints where a run was when it failed.
pub struct Trace {
    pub seed: u64,
    pub step: u64,
    pub doing: String,
}

impl Trace {
    pub fn new(seed: u64) -> Trace {
        Trace { seed, step: 0, doing: String::new() }
    }
}

impl Drop for Trace {
    fn drop(&mut self) {
        if std::thread::panicking() {
            std::eprintln!("attack failed at seed {}, step {}: {}", self.seed, self.step, self.doing);
        }
    }
}
