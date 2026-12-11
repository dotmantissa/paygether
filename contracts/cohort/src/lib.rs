#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env, Executable, String, Vec,
};

use soroban_sdk::ContractExecutable;

const MAX_CAPACITY: u32 = 10;
const MAX_RESERVATIONS: u32 = 24;
const PAGE_SIZE: u32 = 12;
const MAX_WINDOW: u64 = 7 * 86_400;
const MAX_START: u64 = 366 * 86_400;
const ALLOWANCE_BUFFER: u32 = 60;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Selection {
    FirstCome,
    Random,
    Manual,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Listing {
    pub title: String,
    pub description: String,
    pub venue: String,
    pub starts_at: u64,
    pub closes_at: u64,
    pub seat_price: i128,
    pub minimum: u32,
    pub capacity: u32,
    pub selection: Selection,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub organizer: Address,
    pub asset: Address,
    pub listing: Listing,
    pub cutoff_ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
#[cfg_attr(not(target_family = "wasm"), allow(clippy::large_enum_variant))]
pub enum Configuration {
    Directory(Address),
    Event(Terms),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventRef {
    pub number: u32,
    pub id: Address,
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
pub enum Settlement {
    Unfunded,
    Funded(Funding),
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Open,
    Drawn,
    Funded,
    Expired,
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Event {
    pub terms: Terms,
    pub reservations: Vec<Address>,
    pub draw: Vec<Address>,
    pub funding: Settlement,
    pub status: Status,
}

#[contracttype]
enum Key {
    DirectoryAsset,
    Count,
    Entry(u32),
    Terms,
    Reservations,
    Draw,
    Funding,
    Cancelled,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum EventError {
    InvalidListing = 101,
    InvalidDeadline = 102,
    WrongInstance = 103,
    InvalidAsset = 104,
    NotOpen = 105,
    InvalidWallet = 106,
    AlreadyReserved = 107,
    NotReserved = 108,
    PoolFull = 109,
    InvalidRoster = 110,
    BelowMinimum = 111,
    WrongSelection = 112,
    RosterChanged = 113,
    InsufficientFunds = 114,
    DirectoryFull = 115,
}

#[contractevent(topics = ["event_published"], data_format = "single-value")]
pub struct EventPublished {
    pub event: EventRef,
}

#[contractevent(topics = ["cohort_funded"], data_format = "single-value")]
pub struct CohortFunded {
    pub funding: Funding,
}

#[contract]
pub struct Cohort;

#[contractimpl]
impl Cohort {
    pub fn __constructor(env: Env, config: Configuration) -> Result<(), EventError> {
        let storage = env.storage().instance();
        match config {
            Configuration::Directory(asset) => {
                require_asset(&asset)?;
                storage.set(&Key::DirectoryAsset, &asset);
            }
            Configuration::Event(terms) => {
                require_asset(&terms.asset)?;
                validate_listing(&env, &terms.listing)?;
                if terms.cutoff_ledger != cutoff(&env, terms.listing.closes_at)? {
                    return Err(EventError::InvalidDeadline);
                }
                storage.set(&Key::Terms, &terms);
                storage.set(&Key::Reservations, &Vec::<Address>::new(&env));
            }
        }
        let ttl = env.storage().max_ttl();
        storage.extend_ttl(ttl / 2, ttl);
        Ok(())
    }

    pub fn directory_asset(env: Env) -> Result<Address, EventError> {
        env.storage()
            .instance()
            .get(&Key::DirectoryAsset)
            .ok_or(EventError::WrongInstance)
    }

    pub fn publish(env: Env, organizer: Address, listing: Listing) -> Result<EventRef, EventError> {
        let asset = Self::directory_asset(env.clone())?;
        validate_listing(&env, &listing)?;
        let cutoff_ledger = cutoff(&env, listing.closes_at)?;
        organizer.require_auth();
        let token = token::StellarAssetClient::new(&env, &asset);
        if !matches!(organizer.executable(), Some(Executable::Account))
            || !matches!(token.try_authorized(&organizer), Ok(Ok(true)))
        {
            return Err(EventError::InvalidWallet);
        }
        let storage = env.storage().instance();
        let count: u32 = storage.get(&Key::Count).unwrap_or(0);
        let number = count.checked_add(1).ok_or(EventError::DirectoryFull)?;
        let Some(Executable::Wasm(hash)) = env.current_contract_address().executable() else {
            return Err(EventError::WrongInstance);
        };
        let mut salt = [0; 32];
        salt[28..].copy_from_slice(&number.to_be_bytes());
        let id = env
            .deployer()
            .with_current_contract(BytesN::from_array(&env, &salt))
            .deploy_contract(
                ContractExecutable::Wasm(hash),
                (Configuration::Event(Terms {
                    organizer,
                    asset,
                    listing,
                    cutoff_ledger,
                }),),
            );
        let event = EventRef { number, id };
        let key = Key::Entry(number);
        let ttl = env.storage().max_ttl();
        let index = env.storage().persistent();
        index.set(&key, &event.id);
        index.extend_ttl(&key, ttl / 2, ttl);
        storage.set(&Key::Count, &number);
        storage.extend_ttl(ttl / 2, ttl);
        EventPublished {
            event: event.clone(),
        }
        .publish(&env);
        Ok(event)
    }

    pub fn lookup(env: Env, number: u32) -> Result<Option<Address>, EventError> {
        Self::directory_asset(env.clone())?;
        Ok(env.storage().persistent().get(&Key::Entry(number)))
    }

    pub fn page(env: Env, before: u32, limit: u32) -> Result<Vec<EventRef>, EventError> {
        Self::directory_asset(env.clone())?;
        let count: u32 = env.storage().instance().get(&Key::Count).unwrap_or(0);
        let mut number = if before == 0 {
            count
        } else {
            count.min(before - 1)
        };
        let mut events = Vec::new(&env);
        for _ in 0..limit.min(PAGE_SIZE) {
            if number == 0 {
                break;
            }
            let id = env
                .storage()
                .persistent()
                .get(&Key::Entry(number))
                .ok_or(EventError::WrongInstance)?;
            events.push_back(EventRef { number, id });
            number -= 1;
        }
        Ok(events)
    }

    pub fn get_event(env: Env) -> Result<Event, EventError> {
        let storage = env.storage().instance();
        let terms: Terms = storage.get(&Key::Terms).ok_or(EventError::WrongInstance)?;
        let draw: Vec<Address> = storage.get(&Key::Draw).unwrap_or_else(|| Vec::new(&env));
        let funding: Option<Funding> = storage.get(&Key::Funding);
        let status = if funding.is_some() {
            Status::Funded
        } else if storage.get(&Key::Cancelled).unwrap_or(false) {
            Status::Cancelled
        } else if env.ledger().sequence() >= terms.cutoff_ledger
            || env.ledger().timestamp() >= terms.listing.closes_at
        {
            Status::Expired
        } else if !draw.is_empty() {
            Status::Drawn
        } else {
            Status::Open
        };
        Ok(Event {
            terms,
            reservations: storage.get(&Key::Reservations).unwrap(),
            draw,
            funding: funding.map_or(Settlement::Unfunded, Settlement::Funded),
            status,
        })
    }

    pub fn reserve(env: Env, attendee: Address) -> Result<(), EventError> {
        let mut event = Self::get_event(env.clone())?;
        if event.status != Status::Open {
            return Err(EventError::NotOpen);
        }
        if attendee == event.terms.organizer
            || !matches!(attendee.executable(), Some(Executable::Account))
        {
            return Err(EventError::InvalidWallet);
        }
        if event.reservations.contains(&attendee) {
            return Err(EventError::AlreadyReserved);
        }
        if event.reservations.len() >= MAX_RESERVATIONS {
            return Err(EventError::PoolFull);
        }
        attendee.require_auth();
        let token = token::StellarAssetClient::new(&env, &event.terms.asset);
        if !can_pay(&token, &attendee, event.terms.listing.seat_price) {
            return Err(EventError::InsufficientFunds);
        }
        set_allowance(
            &env,
            &event.terms,
            &attendee,
            event.terms.listing.seat_price,
        );
        event.reservations.push_back(attendee);
        env.storage()
            .instance()
            .set(&Key::Reservations, &event.reservations);
        Ok(())
    }

    pub fn revoke(env: Env, attendee: Address) -> Result<(), EventError> {
        let mut event = Self::get_event(env.clone())?;
        let index = event
            .reservations
            .first_index_of(&attendee)
            .ok_or(EventError::NotReserved)?;
        if matches!(event.funding, Settlement::Funded(funding) if funding.attendees.contains(&attendee))
        {
            return Err(EventError::NotReserved);
        }
        attendee.require_auth();
        set_allowance(&env, &event.terms, &attendee, 0);
        event.reservations.remove(index);
        env.storage()
            .instance()
            .set(&Key::Reservations, &event.reservations);
        Ok(())
    }

    pub fn cancel(env: Env) -> Result<(), EventError> {
        let event = active_event(&env)?;
        event.terms.organizer.require_auth();
        env.storage().instance().set(&Key::Cancelled, &true);
        Ok(())
    }

    pub fn draw(env: Env) -> Result<(), EventError> {
        let event = active_event(&env)?;
        if event.terms.listing.selection != Selection::Random || event.status != Status::Open {
            return Err(EventError::WrongSelection);
        }
        let mut order = event.reservations;
        if order.len() < event.terms.listing.minimum {
            return Err(EventError::BelowMinimum);
        }
        event.terms.organizer.require_auth();
        env.prng().shuffle(&mut order);
        env.storage().instance().set(&Key::Draw, &order);
        Ok(())
    }

    pub fn preview(env: Env) -> Result<Vec<Address>, EventError> {
        let event = active_event(&env)?;
        automatic_roster(&env, &event)
    }

    pub fn settle(env: Env, attendees: Vec<Address>) -> Result<Funding, EventError> {
        let event = active_event(&env)?;
        let terms = &event.terms;
        if attendees.len() < terms.listing.minimum {
            return Err(EventError::BelowMinimum);
        }
        if attendees.len() > terms.listing.capacity
            || attendees.iter().enumerate().any(|(index, attendee)| {
                attendees.first_index_of(&attendee) != Some(index as u32)
                    || !event.reservations.contains(&attendee)
            })
        {
            return Err(EventError::InvalidRoster);
        }
        if terms.listing.selection != Selection::Manual
            && attendees != automatic_roster(&env, &event)?
        {
            return Err(EventError::RosterChanged);
        }
        terms.organizer.require_auth();
        let token = token::TokenClient::new(&env, &terms.asset);
        let spender = env.current_contract_address();
        for attendee in attendees.iter() {
            token.transfer_from(
                &spender,
                &attendee,
                &terms.organizer,
                &terms.listing.seat_price,
            );
        }
        let funding = Funding {
            ledger: env.ledger().sequence(),
            total: terms.listing.seat_price * i128::from(attendees.len()),
            attendees,
        };
        env.storage().instance().set(&Key::Funding, &funding);
        CohortFunded {
            funding: funding.clone(),
        }
        .publish(&env);
        Ok(funding)
    }
}

fn require_asset(asset: &Address) -> Result<(), EventError> {
    if asset.executable() != Some(Executable::StellarAsset) {
        return Err(EventError::InvalidAsset);
    }
    Ok(())
}

fn validate_listing(env: &Env, listing: &Listing) -> Result<(), EventError> {
    if !valid_text::<96>(&listing.title)
        || !valid_text::<600>(&listing.description)
        || !valid_text::<128>(&listing.venue)
        || listing.minimum == 0
        || listing.minimum > listing.capacity
        || listing.capacity > MAX_CAPACITY
        || !(1..=i128::from(i64::MAX) / i128::from(MAX_CAPACITY)).contains(&listing.seat_price)
    {
        return Err(EventError::InvalidListing);
    }
    if listing.starts_at < listing.closes_at
        || listing.starts_at.saturating_sub(env.ledger().timestamp()) > MAX_START
    {
        return Err(EventError::InvalidDeadline);
    }
    Ok(())
}

fn valid_text<const MAX: usize>(value: &String) -> bool {
    let len = value.len() as usize;
    if len == 0 || len > MAX {
        return false;
    }
    let mut bytes = [0; MAX];
    value.copy_into_slice(&mut bytes[..len]);
    core::str::from_utf8(&bytes[..len]).is_ok_and(|text| !text.trim().is_empty())
}

fn cutoff(env: &Env, closes_at: u64) -> Result<u32, EventError> {
    let seconds = closes_at
        .checked_sub(env.ledger().timestamp())
        .filter(|seconds| (60..=MAX_WINDOW).contains(seconds))
        .ok_or(EventError::InvalidDeadline)?;
    let remaining = seconds.div_ceil(4) as u32 + ALLOWANCE_BUFFER;
    if remaining >= env.storage().max_ttl() {
        return Err(EventError::InvalidDeadline);
    }
    env.ledger()
        .sequence()
        .checked_add(remaining)
        .ok_or(EventError::InvalidDeadline)
}

fn active_event(env: &Env) -> Result<Event, EventError> {
    let event = Cohort::get_event(env.clone())?;
    if !matches!(event.status, Status::Open | Status::Drawn) {
        return Err(EventError::NotOpen);
    }
    Ok(event)
}

fn can_pay(token: &token::StellarAssetClient, attendee: &Address, price: i128) -> bool {
    matches!(token.try_balance(attendee), Ok(Ok(balance)) if balance >= price)
        && matches!(token.try_authorized(attendee), Ok(Ok(true)))
}

fn automatic_roster(env: &Env, event: &Event) -> Result<Vec<Address>, EventError> {
    let order = match event.terms.listing.selection {
        Selection::FirstCome => &event.reservations,
        Selection::Random if event.status == Status::Drawn => &event.draw,
        _ => return Err(EventError::WrongSelection),
    };
    let token = token::StellarAssetClient::new(env, &event.terms.asset);
    let spender = env.current_contract_address();
    let price = event.terms.listing.seat_price;
    let mut attendees = Vec::new(env);
    for attendee in order.iter() {
        if event.reservations.contains(&attendee)
            && token.allowance(&attendee, &spender) >= price
            && can_pay(&token, &attendee, price)
        {
            attendees.push_back(attendee);
            if attendees.len() == event.terms.listing.capacity {
                break;
            }
        }
    }
    Ok(attendees)
}

fn set_allowance(env: &Env, terms: &Terms, attendee: &Address, amount: i128) {
    token::TokenClient::new(env, &terms.asset).approve(
        attendee,
        &env.current_contract_address(),
        &amount,
        &(terms.cutoff_ledger - 1),
    );
}

#[cfg(test)]
mod test;
