//! Builds the top-level server router.

use crate::{
    api::cursor::beacon::RuntimeBeacon, cursor::transport::TransportRegistry,
    network::NetworkClients, Result,
};

pub fn router(
    registry: TransportRegistry,
    clients: NetworkClients,
    beacon: RuntimeBeacon,
) -> Result<axum::Router> {
    super::cursor::router(registry, clients, beacon)
}
