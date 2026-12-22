#![no_std]
//! # allowance-guard
//!
//! An OpenZeppelin v0.8 `Policy` for Warden Allowance. It adds what the stock
//! `spending_limit` policy lacks: a per-transaction maximum, a start ledger and an optional payee allowlist.
//! Attach it to a `CallContract(token)` context rule next to the agent's signer
//! and `spending_limit`.
//!
//! There is deliberately no balance floor: reading the token's balance from inside
//! its own `transfer` is a contract re-entry, which Soroban forbids (found on testnet,
//! see FULL_ORBIT.md).
//!
//! The guard only ever permits `transfer(from, to, amount)` on the rule's own
//! token. `approve`, `transfer_from` and every other call are `NotAllowed`, so
//! an agent cannot grant itself spending power through the token.
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short, Address, Env, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

#[cfg(test)]
mod test;

/// Longest payee allowlist. `enforce` scans it linearly on every transfer.
pub const MAX_PAYEES: u32 = 20;
const DAY_IN_LEDGERS: u32 = 17280;
const EXTEND_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = EXTEND_AMOUNT - DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct GuardParams {
    /// Largest single transfer, inclusive. Must be > 0.
    pub max_per_tx: i128,
    /// Transfers are refused while the ledger sequence is below this.
    pub valid_from_ledger: u32,
    /// If not empty, `transfer` may only pay one of these addresses. Empty means any payee.
    pub payees: Vec<Address>,
}

#[contracttype]
#[derive(Clone)]
enum StorageKey {
    Params(Address, u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum GuardError {
    NotInstalled = 4300,
    AlreadyInstalled = 4301,
    InvalidParams = 4302,
    OverMaxPerTx = 4303,
    NotYetValid = 4304,
    // 4305 was BelowBalanceFloor. Retired: the token balance cannot be read during its own transfer.
    NotAllowed = 4306,
    NegativeAmount = 4307,
    PayeeNotAllowed = 4308,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct GuardInstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub max_per_tx: i128,
    pub valid_from_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct GuardChanged {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub max_per_tx: i128,
    pub valid_from_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct GuardUninstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
}

fn validate(e: &Env, p: &GuardParams) {
    if p.max_per_tx <= 0 || p.payees.len() > MAX_PAYEES {
        panic_with_error!(e, GuardError::InvalidParams)
    }
}

fn load(e: &Env, rule_id: u32, account: &Address) -> GuardParams {
    let key = StorageKey::Params(account.clone(), rule_id);
    e.storage()
        .persistent()
        .get(&key)
        .inspect(|_| {
            e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, EXTEND_AMOUNT);
        })
        .unwrap_or_else(|| panic_with_error!(e, GuardError::NotInstalled))
}

#[contract]
pub struct AllowanceGuard;

#[contractimpl]
impl Policy for AllowanceGuard {
    type AccountParams = GuardParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();

        if authenticated_signers.is_empty() {
            panic_with_error!(e, GuardError::NotAllowed)
        }
        let params = load(e, context_rule.id, &smart_account);

        let token_addr = match &context_rule.context_type {
            ContextRuleType::CallContract(t) => t.clone(),
            _ => panic_with_error!(e, GuardError::NotAllowed),
        };

        let (fn_name, args) = match &context {
            Context::Contract(ContractContext { contract, fn_name, args }) if contract == &token_addr => {
                (fn_name.clone(), args.clone())
            }
            _ => panic_with_error!(e, GuardError::NotAllowed),
        };
        if fn_name != symbol_short!("transfer") || args.len() != 3 {
            panic_with_error!(e, GuardError::NotAllowed)
        }
        let amount = match args.get(2).and_then(|v| i128::try_from_val(e, &v).ok()) {
            Some(a) => a,
            None => panic_with_error!(e, GuardError::NotAllowed),
        };

        if amount < 0 {
            panic_with_error!(e, GuardError::NegativeAmount)
        }
        // A zero transfer moves nothing, so it is always permitted. Otherwise
        // lowering a limit could lock the agent out of harmless calls.
        if amount == 0 {
            return;
        }
        if e.ledger().sequence() < params.valid_from_ledger {
            panic_with_error!(e, GuardError::NotYetValid)
        }
        if !params.payees.is_empty() {
            // The payee is the transfer's second argument. An unreadable one is refused.
            let to = match args.get(1).and_then(|v| Address::try_from_val(e, &v).ok()) {
                Some(a) => a,
                None => panic_with_error!(e, GuardError::NotAllowed),
            };
            if !params.payees.contains(&to) {
                panic_with_error!(e, GuardError::PayeeNotAllowed)
            }
        }
        if amount > params.max_per_tx {
            panic_with_error!(e, GuardError::OverMaxPerTx)
        }
    }

    fn install(e: &Env, install_params: GuardParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if !matches!(context_rule.context_type, ContextRuleType::CallContract(_)) {
            panic_with_error!(e, GuardError::NotAllowed)
        }
        validate(e, &install_params);
        let key = StorageKey::Params(smart_account.clone(), context_rule.id);
        if e.storage().persistent().has(&key) {
            panic_with_error!(e, GuardError::AlreadyInstalled)
        }
        e.storage().persistent().set(&key, &install_params);
        e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, EXTEND_AMOUNT);
        GuardInstalled {
            smart_account,
            context_rule_id: context_rule.id,
            max_per_tx: install_params.max_per_tx,
            valid_from_ledger: install_params.valid_from_ledger,
        }
        .publish(e);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = StorageKey::Params(smart_account.clone(), context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(e, GuardError::NotInstalled)
        }
        e.storage().persistent().remove(&key);
        GuardUninstalled { smart_account, context_rule_id: context_rule.id }.publish(e);
    }
}

#[contractimpl]
impl AllowanceGuard {
    /// Owner-authorized change of the guard's limits. Only the smart account
    /// itself can call this, so the agent can never widen its own limits.
    pub fn set_params(e: &Env, params: GuardParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        validate(e, &params);
        let key = StorageKey::Params(smart_account.clone(), context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(e, GuardError::NotInstalled)
        }
        e.storage().persistent().set(&key, &params);
        e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, EXTEND_AMOUNT);
        GuardChanged {
            smart_account,
            context_rule_id: context_rule.id,
            max_per_tx: params.max_per_tx,
            valid_from_ledger: params.valid_from_ledger,
        }
        .publish(e);
    }

    pub fn get_params(e: &Env, context_rule_id: u32, smart_account: Address) -> GuardParams {
        load(e, context_rule_id, &smart_account)
    }
}
