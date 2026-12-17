extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext},
    symbol_short,
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    Address, Env, IntoVal, String as SString, Symbol, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

use crate::{AllowanceGuard, AllowanceGuardClient, GuardError, GuardParams};

struct Fx {
    e: Env,
    guard: Address,
    account: Address,
    token: Address,
    rule: ContextRule,
}

impl Fx {
    fn client(&self) -> AllowanceGuardClient<'_> {
        AllowanceGuardClient::new(&self.e, &self.guard)
    }

    fn signers(&self) -> Vec<Signer> {
        let mut v = Vec::new(&self.e);
        v.push_back(Signer::Delegated(Address::generate(&self.e)));
        v
    }

    fn ctx(&self, fn_name: Symbol, amount: i128) -> Context {
        let mut args: Vec<soroban_sdk::Val> = Vec::new(&self.e);
        args.push_back(self.account.clone().into_val(&self.e));
        args.push_back(Address::generate(&self.e).into_val(&self.e));
        args.push_back(amount.into_val(&self.e));
        Context::Contract(ContractContext { contract: self.token.clone(), fn_name, args })
    }

    /// Ok on success, Err(contract error code) on refusal.
    fn transfer(&self, amount: i128) -> Result<(), u32> {
        let r = self.client().try_enforce(
            &self.ctx(symbol_short!("transfer"), amount),
            &self.signers(),
            &self.rule,
            &self.account,
        );
        outcome(r)
    }
}

fn outcome<T: core::fmt::Debug, C: core::fmt::Debug>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> Result<(), u32> {
    match r {
        Ok(Ok(_)) => Ok(()),
        Err(Ok(e)) => {
            assert!(e.is_type(soroban_sdk::xdr::ScErrorType::Contract), "not a contract error: {:?}", e);
            Err(e.get_code())
        }
        other => panic!("unexpected result: {:?}", other),
    }
}

fn params(max: i128, from: u32, floor: i128) -> GuardParams {
    GuardParams { max_per_tx: max, valid_from_ledger: from, min_balance_after: floor }
}

fn fx(p: GuardParams, balance: i128) -> Fx {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_sequence_number(1_000);
    let guard = e.register(AllowanceGuard, ());
    let account = Address::generate(&e);
    let admin = Address::generate(&e);
    let token = e.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&e, &token).mint(&account, &balance);
    let rule = ContextRule {
        id: 7,
        context_type: ContextRuleType::CallContract(token.clone()),
        name: SString::from_str(&e, "agent"),
        signers: Vec::new(&e),
        signer_ids: Vec::new(&e),
        policies: Vec::new(&e),
        policy_ids: Vec::new(&e),
        valid_until: None,
    };
    AllowanceGuardClient::new(&e, &guard).install(&p, &rule, &account);
    Fx { e, guard, account, token, rule }
}

#[test]
fn permits_transfer_at_max_per_tx() {
    let f = fx(params(100, 0, 0), 1_000);
    assert!(f.transfer(100).is_ok());
}

#[test]
fn refuses_one_over_max_per_tx() {
    let f = fx(params(100, 0, 0), 1_000);
    assert_eq!(f.transfer(101), Err(4303));
}

#[test]
fn refuses_before_valid_from() {
    let f = fx(params(100, 1_001, 0), 1_000);
    assert_eq!(f.transfer(1), Err(GuardError::NotYetValid as u32));
    f.e.ledger().set_sequence_number(1_001);
    assert!(f.transfer(1).is_ok());
}

#[test]
fn refuses_below_balance_floor() {
    let f = fx(params(1_000, 0, 900), 1_000);
    assert_eq!(f.transfer(101), Err(GuardError::BelowBalanceFloor as u32));
}

#[test]
fn permits_exactly_at_balance_floor() {
    let f = fx(params(1_000, 0, 900), 1_000);
    assert!(f.transfer(100).is_ok());
}

#[test]
fn refuses_approve_on_same_token() {
    let f = fx(params(100, 0, 0), 1_000);
    let r = f.client().try_enforce(
        &f.ctx(symbol_short!("approve"), 10),
        &f.signers(),
        &f.rule,
        &f.account,
    );
    assert_eq!(outcome(r), Err(GuardError::NotAllowed as u32));
}

#[test]
fn refuses_transfer_from() {
    let f = fx(params(100, 0, 0), 1_000);
    let r = f.client().try_enforce(
        &f.ctx(Symbol::new(&f.e, "transfer_from"), 10),
        &f.signers(),
        &f.rule,
        &f.account,
    );
    assert_eq!(outcome(r), Err(GuardError::NotAllowed as u32));
}

#[test]
fn zero_amount_is_a_noop() {
    // Even before the start ledger and with the floor above the balance.
    let f = fx(params(100, 5_000, 10_000), 1_000);
    assert!(f.transfer(0).is_ok());
}

#[test]
fn negative_amount_refused() {
    let f = fx(params(100, 0, 0), 1_000);
    assert_eq!(f.transfer(-1), Err(GuardError::NegativeAmount as u32));
}

#[test]
fn refuses_non_call_contract_rule_on_install() {
    let f = fx(params(100, 0, 0), 1_000);
    let mut rule = f.rule.clone();
    rule.id = 8;
    rule.context_type = ContextRuleType::Default;
    let r = f.client().try_install(&params(100, 0, 0), &rule, &f.account);
    assert_eq!(outcome(r), Err(GuardError::NotAllowed as u32));
}

#[test]
fn refuses_invalid_params_on_install() {
    let f = fx(params(100, 0, 0), 1_000);
    let mut rule = f.rule.clone();
    rule.id = 9;
    let r = f.client().try_install(&params(0, 0, 0), &rule, &f.account);
    assert_eq!(outcome(r), Err(GuardError::InvalidParams as u32));
    let r = f.client().try_install(&params(1, 0, -1), &rule, &f.account);
    assert_eq!(outcome(r), Err(GuardError::InvalidParams as u32));
}

#[test]
fn double_install_refused() {
    let f = fx(params(100, 0, 0), 1_000);
    let r = f.client().try_install(&params(100, 0, 0), &f.rule, &f.account);
    assert_eq!(outcome(r), Err(GuardError::AlreadyInstalled as u32));
}

#[test]
fn set_params_requires_account_auth() {
    let f = fx(params(100, 0, 0), 1_000);
    // Drop the blanket mock: nobody authorized the account any more.
    f.e.set_auths(&[]);
    let r = f.client().try_set_params(&params(1_000_000, 0, 0), &f.rule, &f.account);
    assert!(r.is_err() || r.unwrap().is_err(), "set_params must need the smart account's auth");
    assert_eq!(f.client().get_params(&7, &f.account).max_per_tx, 100);
}

#[test]
fn set_params_changes_limits_with_auth() {
    let f = fx(params(100, 0, 0), 1_000);
    f.client().set_params(&params(500, 0, 0), &f.rule, &f.account);
    assert_eq!(f.client().get_params(&7, &f.account).max_per_tx, 500);
    assert!(f.transfer(500).is_ok());
}

#[test]
fn lowering_max_does_not_block_zero_transfer() {
    let f = fx(params(100, 0, 0), 1_000);
    f.client().set_params(&params(1, 0, 0), &f.rule, &f.account);
    assert!(f.transfer(0).is_ok());
    assert_eq!(f.transfer(2), Err(GuardError::OverMaxPerTx as u32));
}

#[test]
fn refuses_transfer_on_a_different_contract() {
    let f = fx(params(100, 0, 0), 1_000);
    let mut args: Vec<soroban_sdk::Val> = Vec::new(&f.e);
    args.push_back(f.account.clone().into_val(&f.e));
    args.push_back(Address::generate(&f.e).into_val(&f.e));
    args.push_back(1i128.into_val(&f.e));
    let ctx = Context::Contract(ContractContext {
        contract: Address::generate(&f.e),
        fn_name: symbol_short!("transfer"),
        args,
    });
    let r = f.client().try_enforce(&ctx, &f.signers(), &f.rule, &f.account);
    assert_eq!(outcome(r), Err(GuardError::NotAllowed as u32));
}

#[test]
fn refuses_without_authenticated_signers() {
    let f = fx(params(100, 0, 0), 1_000);
    let r = f.client().try_enforce(
        &f.ctx(symbol_short!("transfer"), 1),
        &Vec::new(&f.e),
        &f.rule,
        &f.account,
    );
    assert_eq!(outcome(r), Err(GuardError::NotAllowed as u32));
}

#[test]
fn uninstall_removes_params() {
    let f = fx(params(100, 0, 0), 1_000);
    f.client().uninstall(&f.rule, &f.account);
    let r = f.client().try_get_params(&7, &f.account);
    assert_eq!(outcome(r), Err(GuardError::NotInstalled as u32));
    assert_eq!(f.transfer(1), Err(GuardError::NotInstalled as u32));
}

#[test]
fn enforce_requires_account_auth() {
    let f = fx(params(100, 0, 0), 1_000);
    f.e.set_auths(&[]);
    let r = f.client().try_enforce(
        &f.ctx(symbol_short!("transfer"), 1),
        &f.signers(),
        &f.rule,
        &f.account,
    );
    assert!(r.is_err() || r.unwrap().is_err(), "enforce must need the smart account's auth");
}

#[test]
fn huge_amount_is_refused_not_overflowed() {
    // max_per_tx at the top of i128 with a floor set: the balance arithmetic must not overflow.
    let f = fx(params(i128::MAX, 0, 1), 1_000);
    assert_eq!(f.transfer(i128::MAX), Err(GuardError::BelowBalanceFloor as u32));
}

#[test]
fn set_params_on_uninstalled_rule_refused() {
    let f = fx(params(100, 0, 0), 1_000);
    let mut rule = f.rule.clone();
    rule.id = 99;
    let r = f.client().try_set_params(&params(1, 0, 0), &rule, &f.account);
    assert_eq!(outcome(r), Err(GuardError::NotInstalled as u32));
}

#[test]
fn set_params_validates_like_install() {
    let f = fx(params(100, 0, 0), 1_000);
    let r = f.client().try_set_params(&params(0, 0, 0), &f.rule, &f.account);
    assert_eq!(outcome(r), Err(GuardError::InvalidParams as u32));
    assert_eq!(f.client().get_params(&7, &f.account).max_per_tx, 100);
}
