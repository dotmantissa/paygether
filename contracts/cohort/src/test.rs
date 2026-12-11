extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, EnvTestConfig, Ledger},
    xdr, IntoVal, Symbol, TryFromVal,
};
use std::rc::Rc;

const PRICE: i128 = 10_000_000;
const CLOSE: u64 = 600;

struct Fixture {
    env: Env,
    id: Address,
    terms: Terms,
    attendees: [Address; 4],
    classic_asset: xdr::TrustLineAsset,
}

fn add_wallet(env: &Env, seed: u8, asset: &xdr::TrustLineAsset, balance: i128) -> Address {
    let account_id = xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256(
        [seed; 32],
    )));
    let account = xdr::AccountEntry {
        account_id: account_id.clone(),
        balance: 100_000_000,
        thresholds: xdr::Thresholds([1; 4]),
        ..Default::default()
    };
    let line = xdr::TrustLineEntry {
        account_id: account_id.clone(),
        asset: asset.clone(),
        balance: i64::try_from(balance).unwrap(),
        limit: i64::MAX,
        flags: xdr::TrustLineFlags::AuthorizedFlag as u32,
        ..Default::default()
    };
    for data in [
        xdr::LedgerEntryData::Account(account),
        xdr::LedgerEntryData::Trustline(line),
    ] {
        let entry = Rc::new(xdr::LedgerEntry {
            data,
            ..Default::default()
        });
        env.host()
            .add_ledger_entry(&Rc::new(entry.to_key()), &entry, None)
            .unwrap();
    }
    Address::try_from_val(env, &xdr::ScAddress::Account(account_id)).unwrap()
}

impl Fixture {
    fn new(selection: Selection) -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_sequence_number(10);
        let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let xdr::Asset::CreditAlphanum4(alpha) = sac.asset() else {
            panic!("Expected issued asset")
        };
        let classic_asset = xdr::TrustLineAsset::CreditAlphanum4(alpha);
        let organizer = add_wallet(&env, 3, &classic_asset, 0);
        let attendees = core::array::from_fn(|index| {
            add_wallet(&env, 4 + index as u8, &classic_asset, 2 * PRICE)
        });
        let terms = Terms {
            organizer,
            asset: sac.address(),
            cutoff_ledger: cutoff(&env, CLOSE).unwrap(),
            listing: Listing {
                title: String::from_str(&env, "Print workshop"),
                description: String::from_str(&env, "Make illustrations together."),
                venue: String::from_str(&env, "Studio 02"),
                starts_at: 900,
                closes_at: CLOSE,
                seat_price: PRICE,
                minimum: 2,
                capacity: 3,
                selection,
            },
        };
        let id = env.register(Cohort, (Configuration::Event(terms.clone()),));
        Self {
            env,
            id,
            terms,
            attendees,
            classic_asset,
        }
    }

    fn event(&self) -> CohortClient<'_> {
        CohortClient::new(&self.env, &self.id)
    }

    fn token(&self) -> token::TokenClient<'_> {
        token::TokenClient::new(&self.env, &self.terms.asset)
    }

    fn reserve(&self, attendee: &Address) {
        self.event().mock_all_auths().reserve(attendee);
        self.env.set_auths(&[]);
    }

    fn reserve_all(&self) {
        for attendee in &self.attendees {
            self.reserve(attendee);
        }
    }

    fn revoke(&self, attendee: &Address) {
        self.event().mock_all_auths().revoke(attendee);
        self.env.set_auths(&[]);
    }

    fn settle(&self, attendees: &Vec<Address>) -> Funding {
        let funding = self.event().mock_all_auths().settle(attendees);
        self.env.set_auths(&[]);
        funding
    }

    fn roster(&self, indices: &[usize]) -> Vec<Address> {
        Vec::from_iter(
            &self.env,
            indices.iter().map(|index| self.attendees[*index].clone()),
        )
    }
}

#[test]
fn directory_has_bounded_pages_and_rejects_invalid_publications() {
    let fixture = Fixture::new(Selection::FirstCome);
    let id = fixture.env.register(
        Cohort,
        (Configuration::Directory(fixture.terms.asset.clone()),),
    );
    let directory = CohortClient::new(&fixture.env, &id);
    assert_eq!(directory.directory_asset(), fixture.terms.asset);
    assert!(directory.page(&0, &100).is_empty());
    assert_eq!(directory.lookup(&1), None);
    assert_eq!(
        directory.try_get_event(),
        Err(Ok(EventError::WrongInstance))
    );
    let mut listing = fixture.terms.listing.clone();
    listing.minimum = listing.capacity + 1;
    assert_eq!(
        directory.try_publish(&fixture.terms.organizer, &listing),
        Err(Ok(EventError::InvalidListing))
    );
    listing.minimum = 1;
    listing.title = String::from_str(&fixture.env, "  ");
    assert_eq!(
        directory.try_publish(&fixture.terms.organizer, &listing),
        Err(Ok(EventError::InvalidListing))
    );
    assert!(directory
        .try_publish(&fixture.terms.organizer, &fixture.terms.listing)
        .is_err());
    assert!(directory.page(&0, &12).is_empty());
}

#[test]
fn reserve_binds_exact_price_expiry_and_event_spender_without_collecting() {
    let fixture = Fixture::new(Selection::FirstCome);
    let attendee = &fixture.attendees[0];
    assert!(fixture.event().try_reserve(attendee).is_err());
    assert_eq!(fixture.token().allowance(attendee, &fixture.id), 0);
    fixture.event().mock_all_auths().reserve(attendee);
    let auth = fixture.env.auths();
    assert_eq!(auth.len(), 1);
    assert_eq!(auth[0].0, *attendee);
    assert_eq!(
        auth[0].1.function,
        AuthorizedFunction::Contract((
            fixture.id.clone(),
            Symbol::new(&fixture.env, "reserve"),
            (attendee,).into_val(&fixture.env)
        ))
    );
    assert_eq!(auth[0].1.sub_invocations.len(), 1);
    assert_eq!(
        auth[0].1.sub_invocations[0].function,
        AuthorizedFunction::Contract((
            fixture.terms.asset.clone(),
            Symbol::new(&fixture.env, "approve"),
            (
                attendee,
                &fixture.id,
                PRICE,
                fixture.terms.cutoff_ledger - 1
            )
                .into_val(&fixture.env)
        ))
    );
    fixture.env.set_auths(&[]);
    assert_eq!(fixture.token().balance(attendee), 2 * PRICE);
    assert_eq!(fixture.token().balance(&fixture.terms.organizer), 0);
    assert_eq!(fixture.token().allowance(attendee, &fixture.id), PRICE);
    let other = fixture
        .env
        .register(Cohort, (Configuration::Event(fixture.terms.clone()),));
    assert_eq!(fixture.token().allowance(attendee, &other), 0);
    assert_eq!(
        fixture.event().try_reserve(attendee),
        Err(Ok(EventError::AlreadyReserved))
    );
    assert_eq!(
        fixture.event().try_reserve(&fixture.terms.organizer),
        Err(Ok(EventError::InvalidWallet))
    );
    assert_eq!(
        fixture.event().try_settle(&fixture.roster(&[0])),
        Err(Ok(EventError::BelowMinimum))
    );
}

#[test]
fn fcfs_skips_stale_allowances_and_never_changes_the_signed_roster() {
    let fixture = Fixture::new(Selection::FirstCome);
    fixture.reserve_all();
    let event = fixture.event();
    assert_eq!(event.preview(), fixture.roster(&[0, 1, 2]));
    assert_eq!(
        event.try_settle(&fixture.roster(&[1, 2, 3])),
        Err(Ok(EventError::RosterChanged))
    );
    let first = &fixture.attendees[0];
    fixture.token().mock_all_auths().approve(
        first,
        &fixture.id,
        &0,
        &(fixture.terms.cutoff_ledger - 1),
    );
    fixture.env.set_auths(&[]);
    assert_eq!(
        event.try_settle(&fixture.roster(&[0, 1, 2])),
        Err(Ok(EventError::RosterChanged))
    );
    assert_eq!(event.preview(), fixture.roster(&[1, 2, 3]));
    assert!(event.try_settle(&event.preview()).is_err());
    let paid = fixture.settle(&event.preview());
    assert_eq!(paid.total, 3 * PRICE);
    assert_eq!(paid.attendees, fixture.roster(&[1, 2, 3]));
    assert_eq!(event.get_event().status, Status::Funded);
    assert_eq!(
        event.try_settle(&paid.attendees),
        Err(Ok(EventError::NotOpen))
    );
    assert_eq!(
        event.try_revoke(&fixture.attendees[1]),
        Err(Ok(EventError::NotReserved))
    );
    fixture.revoke(first);
    assert_eq!(event.get_event().funding, Settlement::Funded(paid));
}

#[test]
fn manual_selection_is_bounded_and_late_payment_failure_rolls_back() {
    let fixture = Fixture::new(Selection::Manual);
    fixture.reserve_all();
    let event = fixture.event();
    assert_eq!(
        event.try_settle(&fixture.roster(&[0, 1, 2, 3])),
        Err(Ok(EventError::InvalidRoster))
    );
    assert_eq!(
        event.try_settle(&fixture.roster(&[1, 1])),
        Err(Ok(EventError::InvalidRoster))
    );
    let spent = &fixture.attendees[3];
    fixture
        .token()
        .mock_all_auths()
        .transfer(spent, &fixture.attendees[2], &(PRICE + 1));
    let bad = fixture.roster(&[0, 1, 3]);
    assert!(event.mock_all_auths().try_settle(&bad).is_err());
    assert_eq!(event.get_event().status, Status::Open);
    assert_eq!(fixture.token().balance(&fixture.terms.organizer), 0);
    for attendee in &fixture.attendees[..2] {
        assert_eq!(fixture.token().balance(attendee), 2 * PRICE);
        assert_eq!(fixture.token().allowance(attendee, &fixture.id), PRICE);
    }
    let paid = fixture.settle(&fixture.roster(&[2, 0]));
    assert_eq!(paid.attendees, fixture.roster(&[2, 0]));
    assert_eq!(fixture.token().balance(&fixture.terms.organizer), 2 * PRICE);
    assert_eq!(fixture.token().balance(&fixture.id), 0);
    fixture.revoke(&fixture.attendees[1]);
    assert_eq!(
        fixture
            .token()
            .allowance(&fixture.attendees[1], &fixture.id),
        0
    );
}

#[test]
fn random_draw_is_saved_once_and_withdrawals_use_standby_in_draw_order() {
    let fixture = Fixture::new(Selection::Random);
    let event = fixture.event();
    assert_eq!(event.try_draw(), Err(Ok(EventError::BelowMinimum)));
    fixture.reserve_all();
    assert_eq!(event.try_preview(), Err(Ok(EventError::WrongSelection)));
    assert!(event.try_draw().is_err());
    event.mock_all_auths().draw();
    fixture.env.set_auths(&[]);
    let drawn = event.get_event();
    assert_eq!(drawn.status, Status::Drawn);
    assert_eq!(drawn.draw.len(), 4);
    assert!(fixture
        .attendees
        .iter()
        .all(|attendee| drawn.draw.contains(attendee)));
    assert_eq!(event.try_draw(), Err(Ok(EventError::WrongSelection)));
    fixture.revoke(&drawn.draw.first().unwrap());
    let expected = drawn.draw.slice(1..4);
    assert_eq!(event.preview(), expected);
    assert_eq!(event.get_event().draw, drawn.draw);
    assert_eq!(
        event.try_reserve(&drawn.draw.first().unwrap()),
        Err(Ok(EventError::NotOpen))
    );
    assert_eq!(fixture.settle(&expected).attendees, expected);
}

#[test]
fn cancellation_and_both_cutoffs_prevent_payment_but_allow_withdrawal() {
    let fixture = Fixture::new(Selection::Manual);
    fixture.reserve_all();
    let event = fixture.event();
    assert!(event.try_cancel().is_err());
    event.mock_all_auths().cancel();
    assert_eq!(event.get_event().status, Status::Cancelled);
    assert_eq!(
        event.try_settle(&fixture.roster(&[0, 1])),
        Err(Ok(EventError::NotOpen))
    );
    fixture.revoke(&fixture.attendees[0]);

    let expiry = Fixture::new(Selection::FirstCome);
    expiry.reserve_all();
    expiry.env.ledger().set_timestamp(CLOSE);
    assert_eq!(expiry.event().get_event().status, Status::Expired);
    assert_eq!(
        expiry.event().try_settle(&expiry.roster(&[0, 1, 2])),
        Err(Ok(EventError::NotOpen))
    );
    expiry.revoke(&expiry.attendees[0]);
    expiry.env.ledger().set_timestamp(CLOSE - 1);
    expiry
        .env
        .ledger()
        .set_sequence_number(expiry.terms.cutoff_ledger);
    assert_eq!(expiry.event().get_event().status, Status::Expired);
    assert_eq!(
        expiry.token().allowance(&expiry.attendees[1], &expiry.id),
        0
    );
    expiry.revoke(&expiry.attendees[1]);
    assert!(!expiry
        .event()
        .get_event()
        .reservations
        .contains(&expiry.attendees[1]));
}

#[test]
fn reservation_pool_is_bounded_but_reopens_after_withdrawal() {
    let fixture = Fixture::new(Selection::FirstCome);
    for seed in 30..30 + MAX_RESERVATIONS as u8 {
        let attendee = add_wallet(&fixture.env, seed, &fixture.classic_asset, PRICE);
        fixture.reserve(&attendee);
    }
    let standby = &fixture.attendees[0];
    let event = fixture.event();
    assert_eq!(event.try_reserve(standby), Err(Ok(EventError::PoolFull)));
    fixture.revoke(&event.get_event().reservations.first().unwrap());
    fixture.reserve(standby);
    assert_eq!(event.get_event().reservations.last(), Some(standby.clone()));
}
