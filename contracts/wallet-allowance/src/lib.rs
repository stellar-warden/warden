#![no_std]
//! # wallet-allowance
//!
//! Warden Allowance for a classic wallet (a `G...` account). The owner signs `grant` once: it stores the
//! rules and approves this contract on the token (SEP-41 `approve`). The money stays in the wallet. The
//! agent then signs `pay`, and the contract moves tokens with `transfer_from` only if every rule holds.
//!
//! One allowance per (owner, token), because the token keeps one approval per (owner, spender). There is
//! no admin and no upgrade path.
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token::TokenClient,
    Address, Env, Vec,
};

#[cfg(test)]
extern crate std;
#[cfg(test)]
mod test;

/// Longest payee allowlist; `pay` scans it.
pub const MAX_PAYEES: u32 = 20;
/// Most payments inside one rolling period.
pub const MAX_HISTORY: u32 = 64;
const DAY_IN_LEDGERS: u32 = 17280;

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Rules {
    /// The only address whose signature lets `pay` run.
    pub agent: Address,
    /// Largest single payment, inclusive.
    pub per_payment: i128,
    /// Most that can be paid inside any `period_ledgers` ledgers.
    pub per_period: i128,
    pub period_ledgers: u32,
    /// Last ledger on which a payment is allowed.
    pub expires: u32,
    /// Who may be paid. Empty means anyone.
    pub payees: Vec<Address>,
}

#[contracttype]
#[derive(Clone)]
struct Payment {
    ledger: u32,
    amount: i128,
}

#[contracttype]
#[derive(Clone)]
struct State {
    rules: Rules,
    history: Vec<Payment>,
}

#[contracttype]
enum Key {
    Allowance(Address, Address),
}

/// Numbered from 101 so they never collide with the token's own error codes, which surface through `pay`.
#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    NoAllowance = 101,
    Expired = 102,
    NotPositive = 103,
    OverPerPayment = 104,
    OverPeriod = 105,
    PayeeNotAllowed = 106,
    BadRules = 107,
    TooManyPayments = 108,
    NotTheAgent = 109,
    OverTotal = 110,
}

#[contractevent]
pub struct Granted {
    #[topic]
    pub owner: Address,
    #[topic]
    pub token: Address,
    pub total: i128,
    pub rules: Rules,
}

#[contractevent]
pub struct Paid {
    #[topic]
    pub owner: Address,
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Revoked {
    #[topic]
    pub owner: Address,
    #[topic]
    pub token: Address,
}

#[contract]
pub struct WalletAllowance;

#[contractimpl]
impl WalletAllowance {
    /// Give `rules.agent` a budget of `total` from the owner's wallet. Replaces any earlier one for `token`.
    pub fn grant(e: Env, owner: Address, token: Address, total: i128, rules: Rules) -> Result<(), Error> {
        owner.require_auth();
        if total <= 0
            || rules.per_payment <= 0
            || rules.per_period < rules.per_payment
            || rules.period_ledgers == 0
            || rules.expires < e.ledger().sequence()
            || rules.payees.len() > MAX_PAYEES
        {
            return Err(Error::BadRules);
        }
        TokenClient::new(&e, &token).approve(&owner, &e.current_contract_address(), &total, &rules.expires);
        save(&e, &owner, &token, &State { rules: rules.clone(), history: Vec::new(&e) });
        Granted { owner, token, total, rules }.publish(&e);
        Ok(())
    }

    /// The agent pays `to` out of the owner's wallet, if every rule holds.
    pub fn pay(e: Env, owner: Address, token: Address, agent: Address, to: Address, amount: i128) -> Result<(), Error> {
        agent.require_auth();
        let mut state = load(&e, &owner, &token);
        let rules = state.rules.clone();
        let now = e.ledger().sequence();
        let client = TokenClient::new(&e, &token);
        let this = e.current_contract_address();

        let refusal = if agent != rules.agent {
            Some(Error::NotTheAgent)
        } else if now > rules.expires {
            Some(Error::Expired)
        } else if amount <= 0 {
            Some(Error::NotPositive)
        } else if amount > rules.per_payment {
            Some(Error::OverPerPayment)
        } else if !rules.payees.is_empty() && !rules.payees.contains(&to) {
            Some(Error::PayeeNotAllowed)
        } else {
            None
        };
        if let Some(err) = refusal {
            return Err(err);
        }

        let mut history = live(&e, &state.history, rules.period_ledgers);
        if amount > rules.per_period - total_of(&history) {
            return Err(Error::OverPeriod);
        }
        if amount > client.allowance(&owner, &this) {
            return Err(Error::OverTotal);
        }
        // one record per payment, never merged: the write size must not depend on which ledger this lands in,
        // or it can exceed what the simulation declared
        if history.len() >= MAX_HISTORY {
            return Err(Error::TooManyPayments);
        }
        history.push_back(Payment { ledger: now, amount });
        state.history = history;
        save(&e, &owner, &token, &state);

        client.transfer_from(&this, &owner, &to, &amount);
        Paid { owner, token, to, amount }.publish(&e);
        Ok(())
    }

    /// Switch the agent off: forget the rules and set the token approval to zero.
    pub fn revoke(e: Env, owner: Address, token: Address) {
        owner.require_auth();
        TokenClient::new(&e, &token).approve(&owner, &e.current_contract_address(), &0, &0);
        e.storage().persistent().remove(&Key::Allowance(owner.clone(), token.clone()));
        Revoked { owner, token }.publish(&e);
    }

    pub fn rules(e: Env, owner: Address, token: Address) -> Option<Rules> {
        e.storage().persistent().get::<_, State>(&Key::Allowance(owner, token)).map(|s| s.rules)
    }

    /// Paid inside the current rolling period.
    pub fn spent(e: Env, owner: Address, token: Address) -> i128 {
        let state = load(&e, &owner, &token);
        total_of(&live(&e, &state.history, state.rules.period_ledgers))
    }
}

fn load(e: &Env, owner: &Address, token: &Address) -> State {
    let key = Key::Allowance(owner.clone(), token.clone());
    e.storage().persistent().get(&key).unwrap_or_else(|| panic_with_error!(e, Error::NoAllowance))
}

/// Store, keeping the entry alive until the allowance expires (capped by the network maximum).
fn save(e: &Env, owner: &Address, token: &Address, state: &State) {
    let key = Key::Allowance(owner.clone(), token.clone());
    e.storage().persistent().set(&key, state);
    let left = state.rules.expires.saturating_sub(e.ledger().sequence()).saturating_add(DAY_IN_LEDGERS);
    let ttl = left.min(e.storage().max_ttl());
    e.storage().persistent().extend_ttl(&key, ttl, ttl);
}

/// The payments still inside the rolling period.
fn live(e: &Env, history: &Vec<Payment>, period: u32) -> Vec<Payment> {
    let now = e.ledger().sequence();
    let mut out = Vec::new(e);
    for p in history.iter() {
        if p.ledger.saturating_add(period) > now {
            out.push_back(p);
        }
    }
    out
}

fn total_of(history: &Vec<Payment>) -> i128 {
    history.iter().map(|p| p.amount).sum()
}
