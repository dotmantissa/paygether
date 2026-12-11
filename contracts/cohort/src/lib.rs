#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    Executable, Vec,
};

const INVITE_COUNT: u32 = 4;
const SEAT_COUNT: u32 = 3;
const RECEIPT_BUFFER: u32 = 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub host: Address,
    pub asset: Address,
    pub seat_price: i128,
    pub cutoff_ledger: u32,
    pub invitees: Vec<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Funding {
    pub attendees: Vec<Address>,
    pub ledger: u32,
    pub total: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Status {
    Open,
    Funded,
    Expired,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Settlement {
    Unfunded,
    Funded(Funding),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Checkout {
    pub terms: Terms,
    pub approved: Vec<Address>,
    pub funding: Settlement,
    pub status: Status,
}

#[contracttype]
enum Key {
    Terms,
    Approved,
    Funding,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum CheckoutError {
    InvalidPrice = 101,
    InvalidCutoff = 102,
    InvalidInvitees = 103,
    InvalidAsset = 104,
    AlreadyFunded = 105,
    Expired = 106,
    NotInvited = 107,
    AlreadyApproved = 108,
    NotApproved = 109,
    InvalidRoster = 110,
}

#[contractevent(topics = ["cohort_funded"], data_format = "single-value")]
pub struct CohortFunded {
    pub funding: Funding,
}

#[contract]
pub struct Cohort;

#[contractimpl]
impl Cohort {
    pub fn __constructor(env: Env, terms: Terms) -> Result<(), CheckoutError> {
        if !(1..=i128::from(i64::MAX) / i128::from(SEAT_COUNT)).contains(&terms.seat_price) {
            return Err(CheckoutError::InvalidPrice);
        }
        if terms.asset.executable() != Some(Executable::StellarAsset) {
            return Err(CheckoutError::InvalidAsset);
        }
        if !unique(&terms.invitees, INVITE_COUNT) || terms.invitees.contains(&terms.host) {
            return Err(CheckoutError::InvalidInvitees);
        }
        let lifetime = terms
            .cutoff_ledger
            .checked_sub(env.ledger().sequence())
            .filter(|remaining| *remaining > 0)
            .and_then(|remaining| remaining.checked_add(RECEIPT_BUFFER))
            .filter(|lifetime| *lifetime <= env.storage().max_ttl())
            .ok_or(CheckoutError::InvalidCutoff)?;

        let storage = env.storage().instance();
        storage.set(&Key::Terms, &terms);
        storage.set(&Key::Approved, &Vec::<Address>::new(&env));
        storage.extend_ttl(lifetime, lifetime);
        Ok(())
    }

    pub fn get_checkout(env: Env) -> Checkout {
        let storage = env.storage().instance();
        let terms: Terms = storage.get(&Key::Terms).unwrap();
        let funding: Option<Funding> = storage.get(&Key::Funding);
        let status = if funding.is_some() {
            Status::Funded
        } else if env.ledger().sequence() >= terms.cutoff_ledger {
            Status::Expired
        } else {
            Status::Open
        };
        Checkout {
            terms,
            approved: storage.get(&Key::Approved).unwrap(),
            funding: funding
                .map(Settlement::Funded)
                .unwrap_or(Settlement::Unfunded),
            status,
        }
    }

    pub fn approve_seat(env: Env, attendee: Address) -> Result<(), CheckoutError> {
        let mut checkout = open_checkout(&env)?;
        if !checkout.terms.invitees.contains(&attendee) {
            return Err(CheckoutError::NotInvited);
        }
        if checkout.approved.contains(&attendee) {
            return Err(CheckoutError::AlreadyApproved);
        }
        attendee.require_auth();
        token::TokenClient::new(&env, &checkout.terms.asset).approve(
            &attendee,
            &env.current_contract_address(),
            &checkout.terms.seat_price,
            &(checkout.terms.cutoff_ledger - 1),
        );
        checkout.approved.push_back(attendee);
        env.storage()
            .instance()
            .set(&Key::Approved, &checkout.approved);
        Ok(())
    }

    pub fn revoke_seat(env: Env, attendee: Address) -> Result<(), CheckoutError> {
        let mut checkout = open_checkout(&env)?;
        let index = checkout
            .approved
            .first_index_of(&attendee)
            .ok_or(CheckoutError::NotApproved)?;
        attendee.require_auth();
        token::TokenClient::new(&env, &checkout.terms.asset).approve(
            &attendee,
            &env.current_contract_address(),
            &0,
            &(checkout.terms.cutoff_ledger - 1),
        );
        checkout.approved.remove(index);
        env.storage()
            .instance()
            .set(&Key::Approved, &checkout.approved);
        Ok(())
    }

    pub fn settle(env: Env, attendees: Vec<Address>) -> Result<Funding, CheckoutError> {
        let checkout = open_checkout(&env)?;
        if !unique(&attendees, SEAT_COUNT) {
            return Err(CheckoutError::InvalidRoster);
        }
        for attendee in attendees.iter() {
            if !checkout.approved.contains(&attendee) {
                return Err(CheckoutError::NotApproved);
            }
        }
        let terms = checkout.terms;
        terms.host.require_auth();
        let token = token::TokenClient::new(&env, &terms.asset);
        let spender = env.current_contract_address();
        for attendee in attendees.iter() {
            token.transfer_from(&spender, &attendee, &terms.host, &terms.seat_price);
        }

        let funding = Funding {
            attendees,
            ledger: env.ledger().sequence(),
            total: terms.seat_price * i128::from(SEAT_COUNT),
        };
        let storage = env.storage().instance();
        storage.set(&Key::Funding, &funding);
        storage.set(&Key::Approved, &Vec::<Address>::new(&env));
        CohortFunded {
            funding: funding.clone(),
        }
        .publish(&env);
        Ok(funding)
    }
}

fn open_checkout(env: &Env) -> Result<Checkout, CheckoutError> {
    let checkout = Cohort::get_checkout(env.clone());
    match checkout.status {
        Status::Open => Ok(checkout),
        Status::Funded => Err(CheckoutError::AlreadyFunded),
        Status::Expired => Err(CheckoutError::Expired),
    }
}

fn unique(addresses: &Vec<Address>, count: u32) -> bool {
    addresses.len() == count
        && addresses
            .iter()
            .enumerate()
            .all(|(index, address)| addresses.first_index_of(&address) == Some(index as u32))
}

#[cfg(test)]
mod test;
