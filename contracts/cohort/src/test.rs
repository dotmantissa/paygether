use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, EnvTestConfig, Ledger, MockAuth,
        MockAuthInvoke,
    },
    vec, IntoVal, Symbol,
};

const PRICE: i128 = 100_000_000;
const CUTOFF: u32 = 100;

struct Fixture {
    env: Env,
    id: Address,
    terms: Terms,
    invitees: [Address; 4],
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_sequence_number(10);
        let admin = Address::generate(&env);
        let asset = env.register_stellar_asset_contract_v2(admin).address();
        let host = Address::generate(&env);
        let invitees = core::array::from_fn(|_| Address::generate(&env));
        let terms = Terms {
            host,
            asset,
            seat_price: PRICE,
            cutoff_ledger: CUTOFF,
            invitees: Vec::from_array(&env, invitees.clone()),
        };
        let id = env.register(Cohort, (terms.clone(),));
        let admin = token::StellarAssetClient::new(&env, &terms.asset);
        for attendee in &invitees {
            admin.mock_all_auths().mint(attendee, &(2 * PRICE));
        }
        Self {
            env,
            id,
            terms,
            invitees,
        }
    }

    fn checkout(&self) -> CohortClient<'_> {
        CohortClient::new(&self.env, &self.id)
    }

    fn token(&self) -> token::TokenClient<'_> {
        token::TokenClient::new(&self.env, &self.terms.asset)
    }

    fn authorize_seat(&self, signer: &Address, attendee: &Address, method: &str, amount: i128) {
        self.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.id,
                fn_name: method,
                args: (attendee,).into_val(&self.env),
                sub_invokes: &[MockAuthInvoke {
                    contract: &self.terms.asset,
                    fn_name: "approve",
                    args: (attendee, &self.id, amount, CUTOFF - 1).into_val(&self.env),
                    sub_invokes: &[],
                }],
            },
        }]);
    }

    fn approve(&self, attendee: &Address) {
        self.authorize_seat(attendee, attendee, "approve_seat", PRICE);
        self.checkout().approve_seat(attendee);
    }

    fn authorize_settlement(&self, signer: &Address, attendees: &Vec<Address>) {
        self.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.id,
                fn_name: "settle",
                args: (attendees,).into_val(&self.env),
                sub_invokes: &[],
            },
        }]);
    }

    fn roster(&self, last: usize) -> Vec<Address> {
        vec![
            &self.env,
            self.invitees[0].clone(),
            self.invitees[1].clone(),
            self.invitees[last].clone(),
        ]
    }
}

#[test]
fn approval_requires_the_exact_nested_sac_authorization() {
    let fixture = Fixture::new();
    let checkout = fixture.checkout();
    let attendee = &fixture.invitees[0];

    assert!(checkout.try_approve_seat(attendee).is_err());
    fixture.authorize_seat(&fixture.terms.host, attendee, "approve_seat", PRICE);
    assert!(checkout.try_approve_seat(attendee).is_err());
    fixture.authorize_seat(attendee, attendee, "approve_seat", PRICE + 1);
    assert!(checkout.try_approve_seat(attendee).is_err());
    assert_eq!(fixture.token().allowance(attendee, &fixture.id), 0);

    fixture.approve(attendee);
    assert_eq!(
        fixture.env.auths(),
        [(
            attendee.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    fixture.id.clone(),
                    Symbol::new(&fixture.env, "approve_seat"),
                    (attendee,).into_val(&fixture.env)
                )),
                sub_invocations: [AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        fixture.terms.asset.clone(),
                        symbol_short!("approve"),
                        (attendee, &fixture.id, PRICE, CUTOFF - 1).into_val(&fixture.env)
                    )),
                    sub_invocations: Default::default(),
                }]
                .into(),
            }
        )]
    );
    assert_eq!(fixture.token().balance(attendee), 2 * PRICE);
    assert_eq!(fixture.token().balance(&fixture.terms.host), 0);
    assert_eq!(fixture.token().allowance(attendee, &fixture.id), PRICE);
    let other = fixture.env.register(Cohort, (fixture.terms.clone(),));
    assert_eq!(fixture.token().allowance(attendee, &other), 0);
    assert_eq!(
        checkout.try_approve_seat(attendee),
        Err(Ok(CheckoutError::AlreadyApproved))
    );
    assert_eq!(
        checkout.try_approve_seat(&fixture.terms.host),
        Err(Ok(CheckoutError::NotInvited))
    );
}

#[test]
fn late_sac_failure_rolls_back_then_standby_funds_without_reapproval() {
    let fixture = Fixture::new();
    let checkout = fixture.checkout();
    let token = fixture.token();
    let host = &fixture.terms.host;
    for attendee in &fixture.invitees {
        fixture.approve(attendee);
    }
    token.mock_all_auths().transfer(
        &fixture.invitees[2],
        &Address::generate(&fixture.env),
        &(PRICE + 1),
    );
    let before = fixture
        .invitees
        .each_ref()
        .map(|attendee| token.balance(attendee));
    let failed = fixture.roster(2);
    fixture.authorize_settlement(host, &failed);
    assert!(checkout.try_settle(&failed).is_err());
    assert_eq!(checkout.get_checkout().status, Status::Open);
    assert_eq!(checkout.get_checkout().funding, Settlement::Unfunded);
    assert_eq!(checkout.get_checkout().approved, fixture.terms.invitees);
    assert_eq!(token.balance(host), 0);
    for (index, attendee) in fixture.invitees.iter().enumerate() {
        assert_eq!(token.balance(attendee), before[index]);
        assert_eq!(token.allowance(attendee, &fixture.id), PRICE);
    }

    let replacement = fixture.roster(3);
    fixture.authorize_settlement(&fixture.invitees[0], &replacement);
    assert!(checkout.try_settle(&replacement).is_err());
    fixture.authorize_settlement(host, &replacement);
    let funding = checkout.settle(&replacement);
    assert_eq!(funding.attendees, replacement);
    assert_eq!(funding.total, 3 * PRICE);
    assert_eq!(funding.ledger, 10);
    assert_eq!(token.balance(host), 3 * PRICE);
    assert_eq!(token.balance(&fixture.id), 0);
    for (index, attendee) in fixture.invitees.iter().enumerate() {
        let spent = if index == 2 { 0 } else { PRICE };
        assert_eq!(token.balance(attendee), before[index] - spent);
        assert_eq!(token.allowance(attendee, &fixture.id), PRICE - spent);
    }
    fixture.env.ledger().set_sequence_number(CUTOFF);
    let settled = checkout.get_checkout();
    assert_eq!(settled.status, Status::Funded);
    assert_eq!(settled.funding, Settlement::Funded(funding));
    assert_eq!(
        checkout.try_settle(&replacement),
        Err(Ok(CheckoutError::AlreadyFunded))
    );
    assert_eq!(
        checkout.try_revoke_seat(&fixture.invitees[0]),
        Err(Ok(CheckoutError::AlreadyFunded))
    );
}

#[test]
fn revoked_duplicate_and_unapproved_seats_cannot_settle() {
    let fixture = Fixture::new();
    let checkout = fixture.checkout();
    for attendee in &fixture.invitees[..3] {
        fixture.approve(attendee);
    }
    assert_eq!(
        checkout.try_settle(&fixture.roster(3)),
        Err(Ok(CheckoutError::NotApproved))
    );
    assert_eq!(
        checkout.try_settle(&fixture.roster(1)),
        Err(Ok(CheckoutError::InvalidRoster))
    );
    let revoked = &fixture.invitees[2];
    fixture.env.set_auths(&[]);
    assert!(checkout.try_revoke_seat(revoked).is_err());
    fixture.authorize_seat(revoked, revoked, "revoke_seat", 0);
    checkout.revoke_seat(revoked);
    assert_eq!(fixture.token().allowance(revoked, &fixture.id), 0);
    assert_eq!(
        checkout.try_settle(&fixture.roster(2)),
        Err(Ok(CheckoutError::NotApproved))
    );
    fixture.approve(revoked);
    assert_eq!(fixture.token().allowance(revoked, &fixture.id), PRICE);
}

#[test]
fn cutoff_is_the_first_ineligible_ledger() {
    let fixture = Fixture::new();
    let checkout = fixture.checkout();
    for attendee in &fixture.invitees[..3] {
        fixture.approve(attendee);
    }
    let approved = &fixture.invitees[0];
    fixture.env.ledger().set_sequence_number(CUTOFF - 1);
    assert_eq!(checkout.get_checkout().status, Status::Open);
    assert_eq!(fixture.token().allowance(approved, &fixture.id), PRICE);
    fixture.env.ledger().set_sequence_number(CUTOFF);
    assert_eq!(checkout.get_checkout().status, Status::Expired);
    assert_eq!(fixture.token().allowance(approved, &fixture.id), 0);
    assert_eq!(
        checkout.try_settle(&fixture.roster(2)),
        Err(Ok(CheckoutError::Expired))
    );
    assert_eq!(
        checkout.try_approve_seat(&fixture.invitees[3]),
        Err(Ok(CheckoutError::Expired))
    );
    assert_eq!(fixture.token().balance(&fixture.terms.host), 0);
}
