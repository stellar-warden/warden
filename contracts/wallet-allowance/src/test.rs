use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, IntoVal, Symbol, Vec,
};

use crate::{Error, Rules, WalletAllowance, WalletAllowanceClient};

const DAY: u32 = 17280;
const START: u32 = 1000;
const EXPIRES: u32 = START + 3 * DAY;

struct Fx {
    e: Env,
    c: Address,
    token: Address,
    owner: Address,
    agent: Address,
    shop: Address,
    stranger: Address,
}

fn setup() -> Fx {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_sequence_number(START);
    e.ledger().set_max_entry_ttl(30 * DAY);
    let token = e.register_stellar_asset_contract_v2(Address::generate(&e)).address();
    let c = e.register(WalletAllowance, ());
    let owner = Address::generate(&e);
    StellarAssetClient::new(&e, &token).mint(&owner, &1_000);
    let (agent, shop, stranger) = (Address::generate(&e), Address::generate(&e), Address::generate(&e));
    Fx { e, c, token, owner, agent, shop, stranger }
}

impl Fx {
    fn client(&self) -> WalletAllowanceClient<'_> {
        WalletAllowanceClient::new(&self.e, &self.c)
    }
    fn tok(&self) -> TokenClient<'_> {
        TokenClient::new(&self.e, &self.token)
    }
    /// total 100, per payment 5, per day 12, only the shop
    fn rules(&self) -> Rules {
        Rules {
            agent: self.agent.clone(),
            per_payment: 5,
            per_period: 12,
            period_ledgers: DAY,
            expires: EXPIRES,
            payees: vec![&self.e, self.shop.clone()],
        }
    }
    fn grant(&self) {
        self.client().grant(&self.owner, &self.token, &100, &self.rules());
    }
    fn pay(&self, to: &Address, amount: i128) -> Result<(), Error> {
        match self.client().try_pay(&self.owner, &self.token, &self.agent, to, &amount) {
            Ok(_) => Ok(()),
            Err(e) => Err(e.expect("a contract error")),
        }
    }
}

#[test]
fn pays_from_the_owners_wallet_within_the_limits() {
    let f = setup();
    f.grant();
    assert_eq!(f.pay(&f.shop, 4), Ok(()));
    assert_eq!(f.tok().balance(&f.owner), 996);
    assert_eq!(f.tok().balance(&f.shop), 4);
    assert_eq!(f.tok().balance(&f.c), 0);
    assert_eq!(f.tok().allowance(&f.owner, &f.c), 96);
}

#[test]
fn refuses_what_the_rules_do_not_allow_and_moves_nothing() {
    let f = setup();
    f.grant();
    assert_eq!(f.pay(&f.shop, 6), Err(Error::OverPerPayment));
    assert_eq!(f.pay(&f.stranger, 1), Err(Error::PayeeNotAllowed));
    assert_eq!(f.pay(&f.shop, 0), Err(Error::NotPositive));
    assert_eq!(f.pay(&f.shop, -1), Err(Error::NotPositive));
    assert_eq!(f.tok().balance(&f.owner), 1_000);
}

#[test]
fn the_period_limit_rolls() {
    let f = setup();
    f.grant();
    assert_eq!(f.pay(&f.shop, 5), Ok(()));
    f.e.ledger().set_sequence_number(START + 10);
    assert_eq!(f.pay(&f.shop, 5), Ok(()));
    assert_eq!(f.pay(&f.shop, 3), Err(Error::OverPeriod));
    assert_eq!(f.pay(&f.shop, 2), Ok(()));
    assert_eq!(f.client().spent(&f.owner, &f.token), 12);
    // the first payment leaves the window exactly one period after it was made
    f.e.ledger().set_sequence_number(START + DAY - 1);
    assert_eq!(f.pay(&f.shop, 1), Err(Error::OverPeriod));
    f.e.ledger().set_sequence_number(START + DAY);
    assert_eq!(f.client().spent(&f.owner, &f.token), 7);
    assert_eq!(f.pay(&f.shop, 5), Ok(()));
    assert_eq!(f.pay(&f.shop, 1), Err(Error::OverPeriod));
}

/// A limit that starts again at fixed times lets an agent spend it all just before the reset and all of it
/// again just after. This one counts back from now, so the second round is refused until a full period passes.
#[test]
fn spending_the_limit_twice_around_a_reset_is_refused() {
    let f = setup();
    f.grant();
    let reset = 2 * DAY;
    f.e.ledger().set_sequence_number(reset - 1);
    for amount in [5, 5, 2] {
        assert_eq!(f.pay(&f.shop, amount), Ok(()));
    }
    // one ledger later a counter keyed by `ledger / DAY` would be back at zero
    assert_ne!((reset - 1) / DAY, reset / DAY);
    f.e.ledger().set_sequence_number(reset);
    assert_eq!(f.pay(&f.shop, 1), Err(Error::OverPeriod));
    assert_eq!(f.tok().balance(&f.shop), 12);

    f.e.ledger().set_sequence_number(reset - 1 + DAY);
    assert_eq!(f.pay(&f.shop, 1), Ok(()));
}

/// Every payment adds one record, in the same ledger or not. Merging by ledger made the write size depend
/// on when the transaction landed, so it could need more bytes than its simulation declared (seen on testnet).
#[test]
fn every_payment_is_recorded_and_the_history_is_bounded() {
    let f = setup();
    let rules = Rules { per_period: 1_000, ..f.rules() };
    f.client().grant(&f.owner, &f.token, &1_000, &rules);
    for _ in 0..crate::MAX_HISTORY {
        assert_eq!(f.pay(&f.shop, 1), Ok(()));
    }
    assert_eq!(f.pay(&f.shop, 1), Err(Error::TooManyPayments));
    // a period later the records have left the window
    f.e.ledger().set_sequence_number(START + DAY);
    assert_eq!(f.pay(&f.shop, 1), Ok(()));
}

#[test]
fn an_empty_payee_list_allows_any_address() {
    let f = setup();
    let rules = Rules { payees: Vec::new(&f.e), ..f.rules() };
    f.client().grant(&f.owner, &f.token, &100, &rules);
    assert_eq!(f.pay(&f.stranger, 5), Ok(()));
}

#[test]
fn only_the_named_agent_can_pay() {
    let f = setup();
    f.grant();
    let r = f.client().try_pay(&f.owner, &f.token, &f.stranger, &f.shop, &1);
    assert_eq!(r.err().unwrap().unwrap(), Error::NotTheAgent);
}

#[test]
fn stops_at_expiry_and_at_the_total() {
    let f = setup();
    f.client().grant(&f.owner, &f.token, &7, &f.rules());
    assert_eq!(f.pay(&f.shop, 5), Ok(()));
    assert_eq!(f.pay(&f.shop, 5), Err(Error::OverTotal));
    f.e.ledger().set_sequence_number(EXPIRES);
    assert_eq!(f.pay(&f.shop, 1), Ok(()));
    f.e.ledger().set_sequence_number(EXPIRES + 1);
    assert_eq!(f.pay(&f.shop, 1), Err(Error::Expired));
}

#[test]
fn revoke_switches_the_agent_off_and_clears_the_token_approval() {
    let f = setup();
    f.grant();
    assert_eq!(f.pay(&f.shop, 4), Ok(()));
    f.client().revoke(&f.owner, &f.token);
    assert_eq!(f.tok().allowance(&f.owner, &f.c), 0);
    assert_eq!(f.client().rules(&f.owner, &f.token), None);
    assert_eq!(f.pay(&f.shop, 1), Err(Error::NoAllowance));
}

#[test]
fn a_new_grant_replaces_the_old_one_and_starts_counting_again() {
    let f = setup();
    f.grant();
    assert_eq!(f.pay(&f.shop, 5), Ok(()));
    f.grant();
    assert_eq!(f.client().spent(&f.owner, &f.token), 0);
    assert_eq!(f.tok().allowance(&f.owner, &f.c), 100);
}

#[test]
fn rejects_rules_that_make_no_sense() {
    let f = setup();
    let ok = f.rules();
    let many = {
        let mut v = Vec::new(&f.e);
        for _ in 0..=crate::MAX_PAYEES {
            v.push_back(Address::generate(&f.e));
        }
        v
    };
    let bad = [
        (100, Rules { per_payment: 0, ..ok.clone() }),
        (100, Rules { per_period: 4, ..ok.clone() }),
        (100, Rules { period_ledgers: 0, ..ok.clone() }),
        (100, Rules { expires: START - 1, ..ok.clone() }),
        (100, Rules { payees: many, ..ok.clone() }),
        (0, ok.clone()),
    ];
    for (total, rules) in bad {
        let r = f.client().try_grant(&f.owner, &f.token, &total, &rules);
        assert_eq!(r.err().unwrap().unwrap(), Error::BadRules);
    }
}

#[test]
fn one_owner_signature_covers_both_the_rules_and_the_token_approval() {
    let f = setup();
    f.grant();
    let auths = f.e.auths();
    assert_eq!(
        auths,
        std::vec![(
            f.owner.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    f.c.clone(),
                    Symbol::new(&f.e, "grant"),
                    (f.owner.clone(), f.token.clone(), 100_i128, f.rules()).into_val(&f.e),
                )),
                sub_invocations: std::vec![AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        f.token.clone(),
                        Symbol::new(&f.e, "approve"),
                        (f.owner.clone(), f.c.clone(), 100_i128, EXPIRES).into_val(&f.e),
                    )),
                    sub_invocations: std::vec![],
                }],
            }
        )]
    );
}

#[test]
fn a_payment_needs_the_agents_signature_and_not_the_owners() {
    let f = setup();
    f.grant();
    f.client().pay(&f.owner, &f.token, &f.agent, &f.shop, &1);
    let signers: std::vec::Vec<Address> = f.e.auths().into_iter().map(|(a, _)| a).collect();
    assert_eq!(signers, std::vec![f.agent.clone()]);

    f.e.set_auths(&[]);
    assert!(f.client().try_pay(&f.owner, &f.token, &f.agent, &f.shop, &1).is_err());
    assert_eq!(f.tok().balance(&f.shop), 1);
}
