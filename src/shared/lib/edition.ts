/** True when built for Microsoft Store distribution (omits optional P2P/slskd plugin). */
export const STORE_EDITION = import.meta.env.VITE_STORE_EDITION === "1";
