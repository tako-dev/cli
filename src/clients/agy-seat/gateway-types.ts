export interface ResolvedSeatCredentials {
  token: string;
  tokenSource: string;
  gatewayUrl: string;
  takoDir: string;
  homeDir: string;
  stateDir: string;
}

export interface AcquireSeatRequest {
  provider?: "gemini" | "gpt";
  account_code?: string;
  invite_code?: string;
  auto_switch?: boolean;
  force_new_account?: boolean;
  client_kind: string;
  client_os: string;
  device_fingerprint: string;
  device_hardware_id?: string;
  device_name?: string;
  device_os_version?: string;
  lease_token?: string;
  expected_token_hash?: string;
}

export interface AcquireSeatResponse {
  lease_id: number;
  provider?: string;
  lease_token: string;
  codex_base_url?: string;
  account_code: string;
  account_email: string;
  account_tier?: string;
  pro_units?: number;
  max_seats?: number;
  remaining_quota_pct?: number;
  auto_switch?: boolean;
  billing_covered?: boolean;
  subscription_id?: number;
  installation_id?: string;
  slot_no: number;
  expires_at: string;
  remain_quota: number;
  remain_cny: number;
  reused_existing: boolean;
}

export interface SeatLeaseSummary {
  id: number;
  provider?: string;
  account_id: number;
  account_code?: string;
  account_email?: string;
  account_tier?: string;
  slot_no: number;
  auto_switch?: boolean;
  client_kind: string;
  client_os: string;
  status: string;
  expires_at: string;
  last_active_at: string;
}

export interface SeatStatusResponse {
  active: boolean;
  lease?: SeatLeaseSummary;
  active_leases?: SeatLeaseSummary[];
  tako_user?: {
    allowed: boolean;
    user_id: number;
    username: string;
    effective_remain_quota: number;
    available_usd?: number;
  };
  usage?: {
    pool_health?: {
      active_accounts: number;
      total_seats: number;
      occupied_seats: number;
      available_seats: number;
      gemini_seats?: number;
      gpt_seats?: number;
    };
  };
}

export interface CarpoolPlanItem {
  plan_code: string;
  title: string;
  subtitle: string;
  provider: string;
  tier_filter: string;
  whole_account_pro_units: number;
  whole_account_price_cny: number;
  default_max_seats: number;
  single_seat_price_cny: number;
  per_seat_pro_units: number;
  min_purchase_seats?: number;
  max_purchase_seats?: number;
  duration_days: number;
}

export interface CarpoolVehicleCard {
  account_code: string;
  provider: string;
  tier: string;
  tier_label: string;
  pro_units: number;
  package_price_cny: number;
  seat_price_cny: number;
  status: string;
  visibility: string;
  is_exclusive_locked: boolean;
  is_pinned_by_me: boolean;
  is_current_lease: boolean;
  max_seats: number;
  active_seats: number;
  reserved_seats: number;
  available_seats: number;
  remaining_quota_pct: number;
  max_devices?: number;
  total_units?: number;
  sold_units?: number;
  available_units?: number;
  min_purchase_units?: number;
  unit_seat_price_cny?: number;
  max_carpoolers?: number;
  active_carpoolers?: number;
  my_purchased_units?: number;
  quota_known: boolean;
  window_5h_pct: number;
  window_5h_reset_at?: string;
  window_7d_pct: number;
  window_7d_reset_at?: string;
  claude_5h_pct?: number;
  claude_7d_pct?: number;
  my_share_pct?: number;
  my_usable_5h_pct?: number;
  my_usable_7d_pct?: number;
  reset_at?: string;
}

export interface PoolSummary {
  provider: string;
  unit_price_cny: number;
  min_purchase_seats: number;
  seats_per_account: number;
  max_devices_per_account_30d: number;
  purchasable: boolean;
  max_purchasable_seats: number;
  terms?: string[];
}

export interface MySeatSummary {
  total_seats: number;
  active_subscriptions: number;
  monthly_devices_used: number;
  monthly_devices_limit: number;
  usable_5h_pct: number;
  usable_7d_pct: number;
  has_active_lease: boolean;
  auto_switch_enabled: boolean;
  has_bound_pool: boolean;
}

export interface CarpoolHallResponse {
  access_policy: string;
  authenticated: boolean;
  user?: {
    user_id: number;
    username: string;
    group?: string;
    remain_quota: number;
    remain_cny: number;
  };
  plans: CarpoolPlanItem[];
  vehicles: CarpoolVehicleCard[];
  pool_summary?: Record<string, PoolSummary>;
  my_summary?: MySeatSummary | Record<string, MySeatSummary>;
  active_leases?: SeatLeaseSummary[];
}

export interface SwitchSeatRequest {
  provider: "gemini" | "gpt";
  account_code: string;
  client_kind: string;
  device_fingerprint: string;
  lease_token: string;
  from_account_code?: string;
  invite_code?: string;
  auto_switch?: boolean;
}

export interface SwitchSeatResponse {
  ok: boolean;
  switched: boolean;
  already_switched?: boolean;
  account_code: string;
  remaining_pct?: number;
  zero_restart_swap?: boolean;
  lease: {
    id: number;
    provider?: string;
    account_code?: string;
    slot_no: number;
  };
  switch_event?: {
    id?: number;
    lease_id?: number;
    from_account_code?: string;
    to_account_code?: string;
    to_slot_no?: number;
    reason?: string;
  } | null;
}

export interface ReleaseSeatResponse {
  ok: boolean;
  released: boolean;
}

export interface ReleaseReceiptRequest {
  provider: "gemini" | "gpt";
  device_fingerprint: string;
  expected_token_hash: string;
}
