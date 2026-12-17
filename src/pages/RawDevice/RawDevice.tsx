import { useCallback, useContext, useEffect, useMemo, useState } from 'react'
import Box from '@mui/material/Box'
import Typography from '@mui/material/Typography'
import Card from '@mui/material/Card'
import CardContent from '@mui/material/CardContent'
import Button from '@mui/material/Button'
import IconButton from '@mui/material/IconButton'
import Tooltip from '@mui/material/Tooltip'
import TextField from '@mui/material/TextField'
import FormControl from '@mui/material/FormControl'
import InputLabel from '@mui/material/InputLabel'
import Select from '@mui/material/Select'
import MenuItem from '@mui/material/MenuItem'
import Table from '@mui/material/Table'
import TableBody from '@mui/material/TableBody'
import TableCell from '@mui/material/TableCell'
import TableContainer from '@mui/material/TableContainer'
import TableHead from '@mui/material/TableHead'
import TableRow from '@mui/material/TableRow'
import TablePagination from '@mui/material/TablePagination'
import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import DialogTitle from '@mui/material/DialogTitle'
import DialogContent from '@mui/material/DialogContent'
import DialogActions from '@mui/material/DialogActions'
import RefreshIcon from '@mui/icons-material/Refresh'
import VisibilityIcon from '@mui/icons-material/Visibility'
import CheckCircleIcon from '@mui/icons-material/CheckCircle'
import HourglassEmptyIcon from '@mui/icons-material/HourglassEmpty'
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline'
import RadioIcon from '@mui/icons-material/Radio'
import BlockIcon from '@mui/icons-material/Block'
import { styled } from '@mui/material/styles'
import { useNavigate } from 'react-router-dom'

import { useAdminApi } from 'api/adminApi'
import { ShellContext } from 'contexts/ShellContext'
import { pageTitle } from 'utils/pageTitle'
import { routes } from 'config/routes'
import { usePolling } from './usePolling'
import type {
  ConnectionSnapshot,
  ConnectionsResponse,
  MonitorSummary,
} from './api'

const POLL_OPTIONS: { label: string; value: number }[] = [
  { label: '不刷新', value: 0 },
  { label: '5 秒', value: 5000 },
  { label: '10 秒', value: 10000 },
  { label: '30 秒', value: 30000 },
  { label: '1 分钟', value: 60000 },
]
const DEFAULT_POLL_MS = 10000
const DEFAULT_PAGE_SIZE = 20

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

const fmtDuration = (seconds: number): string => {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return `${h}h ${m}m`
}

const fmtBytes = (n: number): string => {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

const fmtTime = (iso?: string | null): string => {
  if (!iso) return '-'
  const t = new Date(iso)
  if (isNaN(t.getTime())) return '-'
  return t.toLocaleString()
}

const StateBadge = ({ state }: { state: string }) => {
  const common = { fontSize: '0.75rem', fontWeight: 600 } as const
  switch (state) {
    case 'authenticated':
      return (
        <Box
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.5,
            color: '#2FB37D',
          }}
        >
          <CheckCircleIcon sx={{ fontSize: '1rem' }} />
          <Typography sx={common}>authenticated</Typography>
        </Box>
      )
    case 'authenticating':
      return (
        <Box
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.5,
            color: '#E0952A',
          }}
        >
          <HourglassEmptyIcon sx={{ fontSize: '1rem' }} />
          <Typography sx={common}>authenticating</Typography>
        </Box>
      )
    default:
      return (
        <Box
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.5,
            color: '#7A7A84',
          }}
        >
          <ErrorOutlineIcon sx={{ fontSize: '1rem' }} />
          <Typography sx={common}>{state || 'connected'}</Typography>
        </Box>
      )
  }
}

const StyledTableRow = styled(TableRow)(({ theme }) => ({
  '&:nth-of-type(odd)': { backgroundColor: theme.palette.action.hover },
  '&:last-child td, &:last-child th': { border: 0 },
}))

// ---------------------------------------------------------------------------
// RawDevice page
// ---------------------------------------------------------------------------

interface RawDeviceProps {
  authorization: string
  signinSilent?: () => void
}

export function RawDevice({ authorization, signinSilent }: RawDeviceProps) {
  const { requestJson, command, handleError } = useAdminApi({
    authorization,
    signinSilent,
  })
  const { setTitle, showAlert } = useContext(ShellContext)
  const navigate = useNavigate()
  useEffect(() => {
    setTitle(pageTitle('RawDevice'))
  }, [setTitle])

  // Poll interval — configurable by the user.
  const [pollIntervalMs, setPollIntervalMs] = useState(DEFAULT_POLL_MS)
  const pollingEnabled = pollIntervalMs > 0

  // Summary poll.
  const fetchSummary = () =>
    requestJson<MonitorSummary>('admin/rawdevice/summary', { method: 'GET' })
  const [summary, summaryLoading, , , refreshSummary] =
    usePolling<MonitorSummary>(fetchSummary, {
      intervalMs: pollIntervalMs,
      enabled: pollingEnabled,
      onError: handleError,
    })

  // Connections poll — re-fetches whenever filters or page change.
  const [page, setPage] = useState(0) // zero-based index for MUI TablePagination
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [deviceIdFilter, setDeviceIdFilter] = useState('')
  const [clientIdFilter, setClientIdFilter] = useState('')
  const [stateFilter, setStateFilter] = useState<string>('')
  const [detailId, setDetailId] = useState<string | null>(null)

  // Disconnect confirm dialog state.
  const [disconnectTarget, setDisconnectTarget] =
    useState<ConnectionSnapshot | null>(null)

  const query = useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page + 1))
    params.set('page_size', String(pageSize))
    if (deviceIdFilter.trim()) params.set('device_id', deviceIdFilter.trim())
    if (clientIdFilter.trim()) params.set('client_id', clientIdFilter.trim())
    if (stateFilter) params.set('state', stateFilter)
    return params.toString()
  }, [page, pageSize, deviceIdFilter, clientIdFilter, stateFilter])

  const fetchConnections = () =>
    requestJson<ConnectionsResponse>(`admin/rawdevice/connections?${query}`, {
      method: 'GET',
    })
  const [
    connections,
    connectionsLoading,
    ,
    connectionsUpdatedAt,
    refreshConnections,
  ] = usePolling<ConnectionsResponse>(fetchConnections, {
    intervalMs: pollIntervalMs,
    enabled: pollingEnabled,
    onError: handleError,
  })

  const refreshAll = () => {
    refreshSummary()
    refreshConnections()
  }

  // --- Monitor navigation ---
  const openMonitorForFiltered = () => {
    const deviceId = deviceIdFilter.trim()
    if (!deviceId) {
      showAlert('请先输入 Device ID', { severity: 'warning' })
      return
    }
    navigate(
      `${routes.RAW_DEVICE_MONITOR}?device_id=${encodeURIComponent(deviceId)}`
    )
  }

  const openMonitorForConnection = (c: ConnectionSnapshot) => {
    if (!c.device_id) {
      showAlert('该连接缺少 Device ID，无法监控', { severity: 'warning' })
      return
    }
    const qp = new URLSearchParams()
    qp.set('device_id', c.device_id)
    if (c.client_id) qp.set('client_id', c.client_id)
    navigate(`${routes.RAW_DEVICE_MONITOR}?${qp.toString()}`)
  }

  // --- Disconnect device connection ---
  const confirmDisconnect = (c: ConnectionSnapshot) => {
    setDisconnectTarget(c)
  }
  const doDisconnect = async () => {
    const c = disconnectTarget
    if (!c) return
    setDisconnectTarget(null)
    try {
      // RawDevice manager registers a DisconnectProvider with the HTTP API
      // Executor, so the standard Admin API "disconnect" call with the
      // device_id as user and the raw client_id as target works as-is.
      await command('disconnect', {
        user: c.device_id ?? '',
        client: c.client_id,
      })
      showAlert(`已断开 ${c.device_id ?? '-'} 的连接`, { severity: 'success' })
      refreshConnections()
      refreshSummary()
    } catch (err) {
      handleError(err)
    }
  }

  // Open detail dialog.
  const [detail, setDetail] = useState<ConnectionSnapshot | null>(null)
  const openDetail = async (clientId: string) => {
    setDetailId(clientId)
    try {
      const snap = await requestJson<ConnectionSnapshot>(
        `admin/rawdevice/connections/${encodeURIComponent(clientId)}`,
        { method: 'GET' }
      )
      setDetail(snap)
    } catch (err) {
      handleError(err)
      setDetailId(null)
    }
  }
  const closeDetail = () => {
    setDetail(null)
    setDetailId(null)
  }

  // Detail polling while the dialog is open.
  const fetchDetail = useCallback(() => {
    if (!detailId) return Promise.reject(new Error('no detail id'))
    return requestJson<ConnectionSnapshot>(
      `admin/rawdevice/connections/${encodeURIComponent(detailId)}`,
      { method: 'GET' }
    )
  }, [detailId, requestJson])

  // Detail polling effect — only active while the dialog is open.
  useEffect(() => {
    if (!detailId) return
    let cancelled = false
    const tick = async () => {
      try {
        const snap = await fetchDetail()
        if (!cancelled) setDetail(snap)
      } catch {
        // Connection may have dropped — keep showing last-known snapshot,
        // the dialog shows "已关闭" below when state is closed.
      }
    }
    void tick()
    const t = window.setInterval(() => {
      if (!document.hidden && !cancelled && pollingEnabled) void tick()
    }, pollIntervalMs)
    const onHidden = () => {
      if (!document.hidden && !cancelled) void tick()
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      cancelled = true
      window.clearInterval(t)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [detailId, fetchDetail, pollingEnabled, pollIntervalMs])

  return (
    <Box sx={{ p: 3 }}>
      {/* --- Header ----------------------------------------------- */}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 3 }}>
        <Typography variant="h5" sx={{ fontWeight: 600 }}>
          RawDevice 监控
        </Typography>
        <Tooltip title="手动刷新所有数据">
          <IconButton onClick={refreshAll} size="small">
            <RefreshIcon />
          </IconButton>
        </Tooltip>
        <Typography variant="caption" color="text.secondary">
          最近更新: {connectionsUpdatedAt?.toLocaleTimeString() ?? '-'}
        </Typography>
        {(summaryLoading || connectionsLoading) && (
          <CircularProgress size={16} />
        )}
      </Box>

      {/* --- Summary cards ---------------------------------------- */}
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', sm: 'repeat(4, 1fr)' },
          gap: 2,
          mb: 3,
        }}
      >
        <SummaryCard
          label="当前连接数"
          value={summary?.total_connections ?? 0}
          color="#2FB37D"
        />
        <SummaryCard
          label="已认证设备"
          value={summary?.authenticated_devices ?? 0}
          color="#3D6FD6"
        />
        <SummaryCard
          label="认证中"
          value={summary?.authenticating ?? 0}
          color="#E0952A"
        />
        <SummaryCard
          label="认证失败累计"
          value={summary?.auth_failure_total ?? 0}
          color="#E84C3B"
        />
      </Box>

      {/* --- Toolbar ---------------------------------------------- */}
      <Card sx={{ mb: 2 }}>
        <CardContent
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 2,
            alignItems: 'center',
          }}
        >
          <TextField
            size="small"
            label="Device ID"
            value={deviceIdFilter}
            onChange={e => {
              setDeviceIdFilter(e.target.value)
              setPage(0)
            }}
            sx={{ minWidth: 180 }}
          />
          <TextField
            size="small"
            label="Client ID"
            value={clientIdFilter}
            onChange={e => {
              setClientIdFilter(e.target.value)
              setPage(0)
            }}
            sx={{ minWidth: 220 }}
          />
          <FormControl size="small" sx={{ minWidth: 150 }}>
            <InputLabel>连接状态</InputLabel>
            <Select
              label="连接状态"
              value={stateFilter}
              onChange={e => {
                setStateFilter(e.target.value)
                setPage(0)
              }}
            >
              <MenuItem value="">全部</MenuItem>
              <MenuItem value="connected">connected</MenuItem>
              <MenuItem value="authenticating">authenticating</MenuItem>
              <MenuItem value="authenticated">authenticated</MenuItem>
              <MenuItem value="rejected">rejected</MenuItem>
            </Select>
          </FormControl>
          <Button variant="outlined" size="small" onClick={refreshConnections}>
            刷新
          </Button>
          <Button
            variant="contained"
            size="small"
            startIcon={<RadioIcon />}
            onClick={openMonitorForFiltered}
          >
            监听
          </Button>
          <FormControl size="small" sx={{ minWidth: 110 }}>
            <InputLabel>自动刷新</InputLabel>
            <Select
              label="自动刷新"
              value={pollIntervalMs}
              onChange={e => setPollIntervalMs(Number(e.target.value))}
            >
              {POLL_OPTIONS.map(opt => (
                <MenuItem key={opt.value} value={opt.value}>
                  {opt.label}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ ml: 'auto' }}
          >
            {pollingEnabled
              ? `每 ${pollIntervalMs / 1000} 秒自动刷新 · 页面隐藏时暂停`
              : '自动刷新已关闭'}
          </Typography>
        </CardContent>
      </Card>

      {/* --- Connections table ------------------------------------ */}
      <Card>
        <TableContainer>
          <Table size="small" stickyHeader>
            <TableHead>
              <TableRow>
                <TableCell>Client ID</TableCell>
                <TableCell>Device ID</TableCell>
                <TableCell>状态</TableCell>
                <TableCell>Remote IP</TableCell>
                <TableCell>连接时间</TableCell>
                <TableCell>连接时长</TableCell>
                <TableCell>最后上行</TableCell>
                <TableCell>最后下行</TableCell>
                <TableCell align="right">上行/下行</TableCell>
                <TableCell align="right">上行/下行字节</TableCell>
                <TableCell align="center">操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {connectionsLoading && !connections ? (
                <TableRow>
                  <TableCell colSpan={11} align="center" sx={{ py: 4 }}>
                    <CircularProgress size={24} />
                  </TableCell>
                </TableRow>
              ) : connections?.items.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={11}
                    align="center"
                    sx={{ py: 4, color: 'text.secondary' }}
                  >
                    暂无设备连接
                  </TableCell>
                </TableRow>
              ) : (
                connections?.items.map(c => (
                  <StyledTableRow key={c.client_id} hover>
                    <TableCell
                      sx={{ fontFamily: 'monospace', fontSize: '0.8rem' }}
                    >
                      {c.client_id}
                    </TableCell>
                    <TableCell sx={{ fontFamily: 'monospace' }}>
                      {c.device_id ?? '-'}
                    </TableCell>
                    <TableCell>
                      <StateBadge state={c.state} />
                    </TableCell>
                    <TableCell>{c.remote_ip}</TableCell>
                    <TableCell>{fmtTime(c.connected_at)}</TableCell>
                    <TableCell>{fmtDuration(c.duration_seconds)}</TableCell>
                    <TableCell>{fmtTime(c.last_upstream_at)}</TableCell>
                    <TableCell>{fmtTime(c.last_downstream_at)}</TableCell>
                    <TableCell align="right">
                      <Typography variant="body2" sx={{ color: '#3D6FD6' }}>
                        ↑{c.upstream_count}
                      </Typography>
                      <Typography variant="body2" sx={{ color: '#E0952A' }}>
                        ↓{c.downstream_count}
                      </Typography>
                    </TableCell>
                    <TableCell align="right">
                      <Typography variant="body2" sx={{ color: '#3D6FD6' }}>
                        ↑{fmtBytes(c.upstream_bytes)}
                      </Typography>
                      <Typography variant="body2" sx={{ color: '#E0952A' }}>
                        ↓{fmtBytes(c.downstream_bytes)}
                      </Typography>
                    </TableCell>
                    <TableCell align="center" sx={{ whiteSpace: 'nowrap' }}>
                      <Tooltip title="查看详情">
                        <IconButton
                          size="small"
                          onClick={() => openDetail(c.client_id)}
                        >
                          <VisibilityIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                      <Tooltip title="监控通讯">
                        <IconButton
                          size="small"
                          color="primary"
                          onClick={() => openMonitorForConnection(c)}
                        >
                          <RadioIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                      <Tooltip title="断开连接">
                        <IconButton
                          size="small"
                          color="error"
                          onClick={() => confirmDisconnect(c)}
                        >
                          <BlockIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    </TableCell>
                  </StyledTableRow>
                ))
              )}
            </TableBody>
          </Table>
        </TableContainer>
        {connections && (
          <TablePagination
            component="div"
            count={connections.total}
            page={page}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={pageSize}
            onRowsPerPageChange={e => {
              setPageSize(parseInt(e.target.value, 10))
              setPage(0)
            }}
            rowsPerPageOptions={[10, 20, 50, 100]}
          />
        )}
      </Card>

      {/* --- Disconnect confirm dialog ---------------------------- */}
      <Dialog
        open={disconnectTarget !== null}
        onClose={() => setDisconnectTarget(null)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>确认断开设备连接</DialogTitle>
        <DialogContent>
          {disconnectTarget && (
            <Box sx={{ py: 1 }}>
              <Typography variant="body1" sx={{ mb: 2 }}>
                确定要断开以下连接吗？此操作不可恢复。
              </Typography>
              <DetailRow
                label="Device ID"
                value={disconnectTarget.device_id ?? '-'}
              />
              <DetailRow label="Client ID" value={disconnectTarget.client_id} />
              <DetailRow label="Remote IP" value={disconnectTarget.remote_ip} />
              <DetailRow label="当前状态" value={disconnectTarget.state} />
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDisconnectTarget(null)}>取消</Button>
          <Button variant="contained" color="error" onClick={doDisconnect}>
            确认断开
          </Button>
        </DialogActions>
      </Dialog>

      {/* --- Detail dialog ---------------------------------------- */}
      <Dialog
        open={detailId !== null}
        onClose={closeDetail}
        maxWidth="md"
        fullWidth
      >
        <DialogTitle>
          连接详情
          {detail && (
            <Typography variant="caption" color="text.secondary" sx={{ ml: 2 }}>
              最后更新: {connectionsUpdatedAt?.toLocaleTimeString() ?? '-'}
            </Typography>
          )}
        </DialogTitle>
        <DialogContent
          sx={{
            display: 'grid',
            gridTemplateColumns: { sm: '1fr 1fr' },
            gap: 2,
          }}
        >
          {detail ? (
            <>
              <DetailSection title="基本信息">
                <DetailRow label="Client ID" value={detail.client_id} mono />
                <DetailRow
                  label="Device ID"
                  value={detail.device_id ?? '-'}
                  mono
                />
                <DetailRow label="Remote IP" value={detail.remote_ip} />
                <DetailRow label="连接状态" value={detail.state} />
                <DetailRow
                  label="连接建立时间"
                  value={fmtTime(detail.connected_at)}
                />
                <DetailRow
                  label="当前连接持续时间"
                  value={fmtDuration(detail.duration_seconds)}
                />
              </DetailSection>
              <DetailSection title="消息 & 流量统计">
                <DetailRow
                  label="上行消息数"
                  value={String(detail.upstream_count)}
                />
                <DetailRow
                  label="下行消息数"
                  value={String(detail.downstream_count)}
                />
                <DetailRow
                  label="上行字节数"
                  value={fmtBytes(detail.upstream_bytes)}
                />
                <DetailRow
                  label="下行字节数"
                  value={fmtBytes(detail.downstream_bytes)}
                />
                <DetailRow
                  label="最后上行时间"
                  value={fmtTime(detail.last_upstream_at)}
                />
                <DetailRow
                  label="最后下行时间"
                  value={fmtTime(detail.last_downstream_at)}
                />
              </DetailSection>
              {detail.state === 'closed' && (
                <Box sx={{ gridColumn: '1 / -1', color: '#E84C3B', py: 1 }}>
                  该连接已关闭
                </Box>
              )}
            </>
          ) : (
            <Box
              sx={{
                py: 4,
                textAlign: 'center',
                color: 'text.secondary',
                gridColumn: '1 / -1',
              }}
            >
              <CircularProgress size={20} sx={{ mr: 1 }} />
              加载中...
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={closeDetail}>关闭</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}

// ---------------------------------------------------------------------------
// Small presentational helpers
// ---------------------------------------------------------------------------

function SummaryCard({
  label,
  value,
  color,
}: {
  label: string
  value: number
  color: string
}) {
  return (
    <Card elevation={2}>
      <CardContent sx={{ textAlign: 'center', py: 3 }}>
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ textTransform: 'uppercase', letterSpacing: 1 }}
        >
          {label}
        </Typography>
        <Typography variant="h4" sx={{ color, fontWeight: 700, mt: 1 }}>
          {value.toLocaleString()}
        </Typography>
      </CardContent>
    </Card>
  )
}

function DetailSection({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <Box>
      <Typography
        variant="subtitle2"
        sx={{
          mb: 1,
          fontWeight: 600,
          textTransform: 'uppercase',
          color: 'text.secondary',
        }}
      >
        {title}
      </Typography>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        {children}
      </Box>
    </Box>
  )
}

function DetailRow({
  label,
  value,
  mono,
}: {
  label: string
  value: string
  mono?: boolean
}) {
  return (
    <Box sx={{ display: 'flex', gap: 1 }}>
      <Typography variant="body2" color="text.secondary" sx={{ minWidth: 140 }}>
        {label}:
      </Typography>
      <Typography
        variant="body2"
        sx={{ fontFamily: mono ? 'monospace' : undefined }}
      >
        {value}
      </Typography>
    </Box>
  )
}
