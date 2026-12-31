// chain-gateway (repo AcoSmrkas/chain-gateway) serves the node and explorer APIs, answers only
// from sources at the chain tip and switches between them itself. Read the chain from here and
// nowhere else.
export const CHAIN_URL = 'https://chain.mewfinance.com';
export const EXPLORER_URL = `${CHAIN_URL}/explorer`;
