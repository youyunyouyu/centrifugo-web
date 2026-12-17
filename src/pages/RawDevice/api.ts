// RawDevice monitor API client. The backend lives at /admin/rawdevice/*.

export interface ConnectionSnapshot {
  client_id: string
  device_id?: string
  state: string
  remote_ip: string
  connected_at: string
  duration_seconds: number
  last_upstream_at?: string | null
  last_downstream_at?: string | null
  upstream_count: number
  downstream_count: number
  upstream_bytes: number
  downstream_bytes: number
}

export interface MonitorSummary {
  total_connections: number
  authenticated_devices: number
  authenticating: number
  auth_failure_total: number
}

export interface ConnectionsResponse {
  total: number
  page: number
  page_size: number
  items: ConnectionSnapshot[]
}

export interface ConnectionsQuery {
  page?: number
  page_size?: number
  device_id?: string
  client_id?: string
  state?: string
}

// --- Monitor Session --------------------------------------------------------

export interface MonitorSessionRequest {
  device_id?: string
}

export interface MonitorSessionResponse {
  user_id: string
  connection_token: string
  expires_at: number
  device_id?: string
  ws_url: string
}
