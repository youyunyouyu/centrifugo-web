import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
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
import Chip from '@mui/material/Chip'
import CircularProgress from '@mui/material/CircularProgress'
import Alert from '@mui/material/Alert'
import Divider from '@mui/material/Divider'
import Paper from '@mui/material/Paper'
import Switch from '@mui/material/Switch'
import FormControlLabel from '@mui/material/FormControlLabel'
import RadioIcon from '@mui/icons-material/Radio'
import RadioButtonUncheckedIcon from '@mui/icons-material/RadioButtonUnchecked'
import SendIcon from '@mui/icons-material/Send'
import StopIcon from '@mui/icons-material/Stop'
import ClearIcon from '@mui/icons-material/Clear'
import DeleteIcon from '@mui/icons-material/Delete'
import PlayArrowIcon from '@mui/icons-material/PlayArrow'
import PauseIcon from '@mui/icons-material/Pause'
import ArrowBackIcon from '@mui/icons-material/ArrowBack'
import AddIcon from '@mui/icons-material/Add'
import OpenInNewIcon from '@mui/icons-material/OpenInNew'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown'
import KeyboardArrowRightIcon from '@mui/icons-material/KeyboardArrowRight'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Centrifuge } from 'centrifuge'

import { useAdminApi } from 'api/adminApi'
import { ShellContext } from 'contexts/ShellContext'
import { routes } from 'config/routes'
import type { MonitorSessionResponse } from './api'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MonitorPublication {
  id: string
  time: number
  channel: string
  message_type?: number
  success?: boolean
  payload: unknown // 剥离外壳后的业务 payload
  raw?: unknown // 保留原始内容，用于异常 fallback
  direction: 'rx' | 'tx' // 接收 / 本地发送记录
}

interface ChannelState {
  channel: string
  enabled: boolean // 前端启用（恢复时只恢复 enabled 的）
  subscribed: boolean // 当前是否已订阅（Centrifugo 侧）
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * 解析 Centrifugo publication data，剥离通讯外壳，只返回业务 payload。
 * 如果外壳结构异常或非 JSON 格式，原样返回 data。
 */
function extractPayload(data: unknown): {
  payload: unknown
  message_type?: number
  success?: boolean
  raw?: unknown
} {
  if (data === null || data === undefined) {
    return { payload: data, raw: data }
  }
  // 外壳识别：包含 message_type 和 payload 字段的 JSON object
  if (typeof data === 'object') {
    const obj = data as Record<string, unknown>
    if ('message_type' in obj && 'payload' in obj) {
      return {
        payload: obj.payload,
        message_type:
          typeof obj.message_type === 'number' ? obj.message_type : undefined,
        success: typeof obj.success === 'boolean' ? obj.success : undefined,
      }
    }
    // 兼容没有外壳的直接 payload
    return { payload: obj, raw: obj }
  }
  // 字符串或其他原始类型，原样展示
  return { payload: data, raw: data }
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString()
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

// JSON 格式化 + 大小估算
function stringifyPayload(payload: unknown): string {
  try {
    return JSON.stringify(payload, null, 2)
  } catch {
    return String(payload)
  }
}

// ---------------------------------------------------------------------------
// Monitor page
// ---------------------------------------------------------------------------

interface MonitorProps {
  authorization: string
  signinSilent?: () => void
}

export function Monitor({ authorization, signinSilent }: MonitorProps) {
  const { requestJson, command, handleError } = useAdminApi({
    authorization,
    signinSilent,
  })
  const { showAlert } = useContext(ShellContext)
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()

  const deviceId = searchParams.get('device_id') ?? ''
  const initialClientId = searchParams.get('client_id') ?? ''

  // -------- Connection state --------
  const [session, setSession] = useState<MonitorSessionResponse | null>(null)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [monitorClientId, setMonitorClientId] = useState<string>('') // centrifuge-js 连接后实际的 Client ID
  const [connected, setConnected] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [, setDisconnectReason] = useState<string>('')

  // -------- Channel state --------
  const defaultChannels = useMemo(() => {
    if (!deviceId) return [] as string[]
    return [`$device:${deviceId}:cmd`, `$device:${deviceId}:event`]
  }, [deviceId])
  const [channels, setChannels] = useState<ChannelState[]>([])
  const channelRef = useRef<ChannelState[]>([])
  useEffect(() => {
    channelRef.current = channels
  }, [channels])

  // -------- Message list --------
  const [messages, setMessages] = useState<MonitorPublication[]>([])
  const [paused, setPaused] = useState(false)
  const pausedRef = useRef(false)
  useEffect(() => {
    pausedRef.current = paused
  }, [paused])
  const [channelFilter, setChannelFilter] = useState<string>('')
  const [keyword, setKeyword] = useState('')
  const maxMessages = 1000
  const listContainerRef = useRef<HTMLDivElement | null>(null)

  // Auto-scroll when new messages arrive. Default ON.
  const [autoScroll, setAutoScroll] = useState(true)
  // Sort order of the message list.
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc')

  // -------- Detail --------
  const [selectedMsgId, setSelectedMsgId] = useState<string | null>(null)

  // -------- Connect / subscribe orchestration --------
  const centrifugeRef = useRef<Centrifuge | null>(null)
  const monitorUserRef = useRef<string>('')
  const needResubscribeRef = useRef<boolean>(false)

  // -------- Publish --------
  // mode 1: 模拟设备上报 event 频道 → 套外壳
  // mode 2: 模拟平台下发 cmd 频道 → 套外壳
  // mode 3: 自定义 → channel 和 data 全由用户输入，不套外壳
  type PublishMode = 'device_event' | 'platform_cmd' | 'custom'
  const [publishMode, setPublishMode] = useState<PublishMode>('device_event')
  const [publishChannel, setPublishChannel] = useState<string>(
    () => '$device:event'
  )
  const [publishPayload, setPublishPayload] = useState<string>(
    '{\n  "type": "",\n  "code": 200,\n  "data": "",\n  "message": ""\n}'
  )
  const [publishMessageType, setPublishMessageType] = useState<number>(1)
  const [publishing, setPublishing] = useState(false)

  // 根据 mode 自动推导默认 channel
  const defaultChannelForMode = useCallback(
    (mode: PublishMode) => {
      if (!deviceId) return ''
      switch (mode) {
        case 'device_event':
          return `$device:event` // 模拟设备 → 全局 event 广播频道
        case 'platform_cmd':
          return `$device:${deviceId}:cmd` // 模拟平台 → 发指定设备的 cmd 频道
        case 'custom':
          return publishChannel
      }
    },
    [deviceId, publishChannel]
  )

  // mode 切换时更新 channel（custom 不自动改，让用户自己输）
  useEffect(() => {
    setPublishChannel(defaultChannelForMode(publishMode))
  }, [publishMode, defaultChannelForMode])

  // 生成 event_id：monitor-{时间戳}-{随机}
  const genEventId = () =>
    `monitor-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

  // -------- Publish implementation --------
  const doPublish = async () => {
    const channel = publishChannel.trim()
    if (!channel) {
      showAlert('请填写发布频道', { severity: 'warning' })
      return
    }

    let parsedPayload: unknown
    try {
      parsedPayload = JSON.parse(publishPayload)
    } catch (e) {
      showAlert(`Payload JSON 格式错误：${(e as Error).message}`, {
        severity: 'error',
      })
      return
    }

    // 构造 Admin API publish params
    let publishParams: { channel: string; data: unknown }
    if (publishMode === 'custom') {
      // 模式 3：自定义，不套外壳
      publishParams = { channel, data: parsedPayload }
    } else {
      // 模式 1 / 2：套统一通讯外壳
      publishParams = {
        channel,
        data: {
          connection_id: initialClientId || monitorClientId || '',
          event_id: genEventId(),
          device_id: deviceId,
          message_type: publishMessageType,
          payload: parsedPayload,
          success: true,
        },
      }
    }

    setPublishing(true)
    try {
      await command('publish', publishParams)
      showAlert('发布成功', { severity: 'success' })
      // 生成本地发送记录
      const pub: MonitorPublication = {
        id: `local-tx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        time: Date.now(),
        channel,
        // 展示时也跟 RX 保持一致：外壳剥离后只留 payload
        payload: parsedPayload,
        message_type: publishMode === 'custom' ? undefined : publishMessageType,
        success: true,
        direction: 'tx',
      }
      setMessages(prev => {
        const next = [...prev, pub]
        if (next.length > maxMessages) next.splice(0, next.length - maxMessages)
        return next
      })
    } catch (err) {
      handleError(err)
    } finally {
      setPublishing(false)
    }
  }

  const resetPublishChannel = () => {
    setPublishChannel(defaultChannelForMode(publishMode))
  }

  // -------- Step 1: 创建 Monitor session --------
  useEffect(() => {
    if (!deviceId) {
      setSessionError('缺少 device_id 参数')
      return
    }
    let cancelled = false
    setSessionError(null)
    ;(async () => {
      try {
        const s = await requestJson<MonitorSessionResponse>(
          'admin/rawdevice/monitor/session',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ device_id: deviceId }),
          }
        )
        if (cancelled) return
        setSession(s)
        monitorUserRef.current = s.user_id
      } catch (err) {
        if (!cancelled) {
          setSessionError(err instanceof Error ? err.message : String(err))
          handleError(err)
        }
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId])

  // -------- Step 2: 连接 centrifuge-js --------
  useEffect(() => {
    if (!session) return

    const client = new Centrifuge(session.ws_url, {
      token: session.connection_token,
    })

    client.on('connected', (ctx: unknown) => {
      // centrifuge-js ConnectedContext 可能直接就是 Client 对象（旧版）
      // 或 { client: Client } 包装（新版）。用宽泛推断避免 TS 严格模式报错。
      const anyCtx = ctx as any
      const cid: string =
        typeof anyCtx === 'string'
          ? anyCtx
          : typeof anyCtx?.client === 'string'
            ? anyCtx.client
            : typeof anyCtx?.client?._id === 'string'
              ? anyCtx.client._id
              : String(anyCtx?.client?._id ?? anyCtx?.client ?? '')
      setMonitorClientId(cid)
      setConnected(true)
      setConnecting(false)
      setDisconnectReason('')

      // 首次连接：初始化默认频道 + 订阅
      if (channelRef.current.length === 0) {
        setChannels(
          defaultChannels.map(ch => ({
            channel: ch,
            enabled: true,
            subscribed: false,
          }))
        )
      }
      // 重连后重新订阅
      needResubscribeRef.current = true
    })

    client.on('disconnected', ctx => {
      setConnected(false)
      setMonitorClientId('')
      if (ctx?.reason) setDisconnectReason(String(ctx.reason))
      // 重连时 Centrifuge 会自动重连，但 Client ID 变了，标记需要重新订阅
      needResubscribeRef.current = true
    })

    client.on('error', err => {
      if (err) {
        // SDK 内部 error —— 不致命，连接可能恢复
      }
    })

    // Server-side Subscription publication 回调
    client.on('publication', ctx => {
      if (pausedRef.current) return
      const parsed = extractPayload(ctx.data)
      const pub: MonitorPublication = {
        id: `${ctx.channel}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        time: Date.now(),
        channel: ctx.channel,
        payload: parsed.payload,
        message_type: parsed.message_type,
        success: parsed.success,
        raw: parsed.raw,
        direction: 'rx',
      }
      setMessages(prev => {
        const next = [...prev, pub]
        if (next.length > maxMessages) next.splice(0, next.length - maxMessages)
        return next
      })
    })

    centrifugeRef.current = client
    setConnecting(true)
    client.connect()

    return () => {
      client.removeAllListeners()
      try {
        client.disconnect()
      } catch {
        /* ignore */
      }
      centrifugeRef.current = null
      setConnected(false)
      setMonitorClientId('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user_id])

  // -------- Step 3: 订阅管理 --------
  const doSubscribe = useCallback(
    async (channel: string) => {
      if (!monitorClientId) {
        showAlert('Monitor 尚未连接', { severity: 'warning' })
        return false
      }
      if (!monitorUserRef.current) {
        showAlert('缺少 Monitor 用户', { severity: 'error' })
        return false
      }
      try {
        await command('subscribe', {
          channel,
          user: monitorUserRef.current,
          client: monitorClientId,
        })
        setChannels(prev =>
          prev.map(c =>
            c.channel === channel ? { ...c, subscribed: true } : c
          )
        )
        return true
      } catch (err) {
        handleError(err)
        showAlert(`订阅 ${channel} 失败`, { severity: 'error' })
        return false
      }
    },
    [monitorClientId, command, handleError, showAlert]
  )

  const doUnsubscribe = useCallback(
    async (channel: string) => {
      if (!monitorClientId) return
      if (!monitorUserRef.current) return
      try {
        await command('unsubscribe', {
          channel,
          user: monitorUserRef.current,
          client: monitorClientId,
        })
        setChannels(prev =>
          prev.map(c =>
            c.channel === channel ? { ...c, subscribed: false } : c
          )
        )
      } catch (err) {
        handleError(err)
        showAlert(`取消订阅 ${channel} 失败`, { severity: 'error' })
      }
    },
    [monitorClientId, command, handleError, showAlert]
  )

  // 重连后自动重新订阅用户启用中的频道
  useEffect(() => {
    if (!connected || !needResubscribeRef.current) return
    if (!monitorClientId) return
    needResubscribeRef.current = false
    // 等一个 tick 让 setChannels 生效
    const tick = async () => {
      const current = channelRef.current
      for (const c of current) {
        if (c.enabled && !c.subscribed) {
          await doSubscribe(c.channel)
        }
      }
    }
    void tick()
  }, [connected, monitorClientId, doSubscribe])

  // 添加自定义频道
  const [newChannelInput, setNewChannelInput] = useState('')
  const addChannel = () => {
    const ch = newChannelInput.trim()
    if (!ch) return
    if (channels.some(c => c.channel === ch)) {
      showAlert('频道已存在', { severity: 'warning' })
      setNewChannelInput('')
      return
    }
    const newState: ChannelState = {
      channel: ch,
      enabled: true,
      subscribed: false,
    }
    setChannels(prev => [...prev, newState])
    setNewChannelInput('')
    // 立即订阅
    if (connected) {
      void doSubscribe(ch)
    }
  }

  const removeChannel = async (ch: string) => {
    const cs = channels.find(c => c.channel === ch)
    if (cs?.subscribed) {
      await doUnsubscribe(ch)
    }
    setChannels(prev => prev.filter(c => c.channel !== ch))
    if (channelFilter === ch) setChannelFilter('')
  }

  // -------- Close monitor --------
  const closeMonitor = () => {
    // 清理 centrifuge-js 由 useEffect cleanup 处理
    // 断开 Monitor 用户（走 Admin API）
    if (monitorUserRef.current && monitorClientId) {
      void command('disconnect', {
        user: monitorUserRef.current,
        client: monitorClientId,
      }).catch(() => {
        /* ignore — best-effort cleanup */
      })
    }
    navigate(routes.RAW_DEVICE)
  }

  // -------- Filtered messages --------
  const filteredMessages = useMemo(() => {
    const filtered = messages.filter(m => {
      if (channelFilter && m.channel !== channelFilter) return false
      if (keyword) {
        const haystack = stringifyPayload(m.payload) + ' ' + m.channel
        if (!haystack.toLowerCase().includes(keyword.toLowerCase()))
          return false
      }
      return true
    })
    // sortOrder asc → oldest first at top (newest at bottom, natural IM view)
    // sortOrder desc → newest first at top
    if (sortOrder === 'asc') {
      filtered.sort((a, b) => a.time - b.time)
    } else {
      filtered.sort((a, b) => b.time - a.time)
    }
    return filtered
  }, [messages, channelFilter, keyword, sortOrder])

  // Auto-scroll the message list when new messages arrive, respecting sortOrder.
  useEffect(() => {
    const el = listContainerRef.current
    if (!el || !autoScroll) return
    if (messages.length === 0) return
    // asc → newest at bottom, scroll to end
    // desc → newest at top, scroll to 0
    if (sortOrder === 'asc') {
      el.scrollTop = el.scrollHeight
    } else {
      el.scrollTop = 0
    }
  }, [messages.length, autoScroll, sortOrder, filteredMessages.length])

  const selectedMsg = useMemo(
    () => messages.find(m => m.id === selectedMsgId) ?? null,
    [messages, selectedMsgId]
  )

  const totalBytes = useMemo(() => {
    let total = 0
    for (const m of filteredMessages) {
      total += new Blob([stringifyPayload(m.payload)]).size
    }
    return total
  }, [filteredMessages])

  // -------- Early states --------
  if (!deviceId) {
    return (
      <Box sx={{ p: 3 }}>
        <Alert severity="error">缺少 device_id 参数</Alert>
        <Button onClick={() => navigate(routes.RAW_DEVICE)} sx={{ mt: 2 }}>
          返回
        </Button>
      </Box>
    )
  }

  if (sessionError) {
    return (
      <Box sx={{ p: 3 }}>
        <Alert severity="error">创建 Monitor 会话失败：{sessionError}</Alert>
        <Button onClick={() => navigate(routes.RAW_DEVICE)} sx={{ mt: 2 }}>
          返回
        </Button>
      </Box>
    )
  }

  if (!session) {
    return (
      <Box sx={{ p: 3, display: 'flex', alignItems: 'center', gap: 1 }}>
        <CircularProgress size={20} />
        <Typography>正在创建 Monitor 会话...</Typography>
      </Box>
    )
  }

  // -------- Main layout --------
  return (
    <Box
      sx={{
        p: 2,
        height: 'calc(100vh - 64px)',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        minHeight: 0,
      }}
    >
      {/* --- Top bar -------------------------------------------- */}
      <Card sx={{ flexShrink: 0 }}>
        <CardContent
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 2,
            alignItems: 'center',
            py: 1.5,
          }}
        >
          <IconButton
            size="small"
            onClick={() => navigate(routes.RAW_DEVICE)}
            title="返回"
          >
            <ArrowBackIcon />
          </IconButton>
          <Typography variant="h6" sx={{ fontWeight: 600 }}>
            监听 {deviceId}
          </Typography>

          <Box
            sx={{
              display: 'flex',
              gap: 1.5,
              alignItems: 'center',
              ml: 2,
              flexWrap: 'wrap',
            }}
          >
            <Chip
              size="small"
              icon={connected ? <RadioIcon /> : <RadioButtonUncheckedIcon />}
              label={connected ? '已连接' : connecting ? '连接中...' : '未连接'}
              color={connected ? 'success' : connecting ? 'warning' : 'default'}
              variant="outlined"
            />
            <Tooltip title={session.user_id}>
              <Chip
                size="small"
                label={`User: ${session.user_id}`}
                variant="outlined"
                sx={{
                  maxWidth: 360,
                  '& .MuiChip-label': {
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  },
                }}
              />
            </Tooltip>
            <Chip
              size="small"
              label={`Client: ${monitorClientId || '-'}`}
              variant="outlined"
            />
            {initialClientId && (
              <Chip
                size="small"
                label={`设备 Client: ${initialClientId}`}
                variant="outlined"
                color="info"
              />
            )}
            <Chip
              size="small"
              label={`频道: ${channels.filter(c => c.subscribed).length}/${channels.length}`}
              variant="outlined"
            />
            <Chip
              size="small"
              label={`消息: ${messages.length}`}
              variant="outlined"
            />
          </Box>

          <Box sx={{ ml: 'auto', display: 'flex', gap: 1 }}>
            <Tooltip title="关闭监控">
              <Button
                size="small"
                variant="outlined"
                color="error"
                onClick={closeMonitor}
                startIcon={<StopIcon />}
              >
                关闭
              </Button>
            </Tooltip>
          </Box>
        </CardContent>
      </Card>

      {/* --- Main 3-col layout ----------------------------------
          关键：gridTemplateRows: '1fr' 强制 grid 行撑满 flex 容器，
          每个 Card 用 height: 100% + overflow: hidden 把滚动条锁在内部。 */}
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          display: 'grid',
          gridTemplateColumns: '240px 1fr 360px',
          gridTemplateRows: '1fr',
          gap: 2,
        }}
      >
        {/* --- Left: channels -------------------------------------- */}
        <Card
          sx={{
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <CardContent sx={{ flexShrink: 0, py: 1.5, px: 2 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
              频道订阅
            </Typography>
          </CardContent>
          <Divider />
          <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto', p: 2 }}>
            {channels.length === 0 ? (
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ py: 4, textAlign: 'center' }}
              >
                {connected ? '暂无频道' : '等待连接后订阅...'}
              </Typography>
            ) : (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {channels.map(c => (
                  <Paper
                    key={c.channel}
                    variant="outlined"
                    sx={{
                      p: 1.5,
                      fontFamily: 'monospace',
                      fontSize: '0.75rem',
                      cursor: 'pointer',
                      borderColor:
                        channelFilter === c.channel
                          ? 'primary.main'
                          : undefined,
                      backgroundColor:
                        channelFilter === c.channel
                          ? 'action.selected'
                          : undefined,
                    }}
                    onClick={() =>
                      setChannelFilter(
                        channelFilter === c.channel ? '' : c.channel
                      )
                    }
                  >
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <Chip
                        size="small"
                        label={c.subscribed ? '订阅中' : '未订阅'}
                        color={c.subscribed ? 'success' : 'default'}
                        sx={{ height: 20, fontSize: '0.65rem' }}
                      />
                      <Typography
                        variant="body2"
                        sx={{
                          flex: 1,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {c.channel}
                      </Typography>
                    </Box>
                    <Box sx={{ display: 'flex', gap: 0.5, mt: 1 }}>
                      {c.subscribed ? (
                        <Button
                          size="small"
                          variant="text"
                          color="warning"
                          sx={{ fontSize: '0.7rem', minHeight: 24 }}
                          onClick={e => {
                            e.stopPropagation()
                            void doUnsubscribe(c.channel)
                          }}
                        >
                          取消
                        </Button>
                      ) : (
                        <Button
                          size="small"
                          variant="text"
                          color="primary"
                          sx={{ fontSize: '0.7rem', minHeight: 24 }}
                          disabled={!connected}
                          onClick={e => {
                            e.stopPropagation()
                            void doSubscribe(c.channel)
                          }}
                        >
                          订阅
                        </Button>
                      )}
                      <Button
                        size="small"
                        variant="text"
                        color="error"
                        sx={{ fontSize: '0.7rem', minHeight: 24, ml: 'auto' }}
                        onClick={e => {
                          e.stopPropagation()
                          void removeChannel(c.channel)
                        }}
                        title="移除频道"
                      >
                        <DeleteIcon fontSize="inherit" />
                      </Button>
                    </Box>
                  </Paper>
                ))}
              </Box>
            )}
          </Box>
          <Divider />
          <Box sx={{ flexShrink: 0, p: 2, display: 'flex', gap: 1 }}>
            <TextField
              size="small"
              label="自定义频道"
              placeholder="$device:xxx:cmd"
              value={newChannelInput}
              onChange={e => setNewChannelInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') addChannel()
              }}
              sx={{ flex: 1 }}
            />
            <Button
              size="small"
              variant="contained"
              disabled={!connected}
              onClick={addChannel}
              title={connected ? '添加并订阅频道' : '等待连接'}
            >
              <AddIcon />
            </Button>
          </Box>
        </Card>

        {/* --- Center: message list -------------------------------- */}
        <Card
          sx={{
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {/* Center toolbar */}
          <CardContent
            sx={{
              flexShrink: 0,
              py: 1,
              px: 2,
              display: 'flex',
              gap: 1,
              alignItems: 'center',
              flexWrap: 'wrap',
            }}
          >
            <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
              实时消息 ({filteredMessages.length} / {messages.length})
            </Typography>

            <FormControlLabel
              control={
                <Switch
                  size="small"
                  checked={autoScroll}
                  onChange={e => setAutoScroll(e.target.checked)}
                />
              }
              label={<Typography variant="caption">自动滚动</Typography>}
              sx={{ mr: 0 }}
              title="新消息到来时是否自动滚动到最新"
            />

            <FormControl size="small" sx={{ minWidth: 110 }}>
              <InputLabel sx={{ fontSize: '0.75rem' }}>排序</InputLabel>
              <Select
                size="small"
                label="排序"
                value={sortOrder}
                onChange={e => setSortOrder(e.target.value as 'asc' | 'desc')}
              >
                <MenuItem value="asc">时间 ↑ 旧→新</MenuItem>
                <MenuItem value="desc">时间 ↓ 新→旧</MenuItem>
              </Select>
            </FormControl>

            <IconButton
              size="small"
              onClick={() => setPaused(p => !p)}
              title={paused ? '恢复展示' : '暂停展示'}
            >
              {paused ? (
                <PlayArrowIcon fontSize="small" />
              ) : (
                <PauseIcon fontSize="small" />
              )}
            </IconButton>
            <IconButton
              size="small"
              onClick={() => {
                setMessages([])
                setSelectedMsgId(null)
              }}
              title="清空消息"
              color="error"
            >
              <DeleteIcon fontSize="small" />
            </IconButton>
            <TextField
              size="small"
              label="关键字"
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              sx={{ minWidth: 130 }}
            />
            {channelFilter && (
              <Chip
                size="small"
                label={`频道: ${channelFilter}`}
                onDelete={() => setChannelFilter('')}
              />
            )}
            <Typography variant="caption" color="text.secondary">
              {fmtBytes(totalBytes)}
            </Typography>
          </CardContent>
          <Divider />
          {/* Message list — 滚动条在此容器内 */}
          <Box
            ref={listContainerRef}
            sx={{
              flex: 1,
              minHeight: 0,
              overflow: 'auto',
              fontFamily: 'monospace',
              fontSize: '0.78rem',
            }}
          >
            {paused && (
              <Alert severity="info" sx={{ m: 1 }}>
                已暂停展示 — 新消息仍在缓冲中
              </Alert>
            )}
            {filteredMessages.length === 0 ? (
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ p: 4, textAlign: 'center' }}
              >
                暂无消息
              </Typography>
            ) : (
              filteredMessages.map(m => (
                <Box
                  key={m.id}
                  onClick={() => setSelectedMsgId(m.id)}
                  sx={{
                    borderBottom: 1,
                    borderColor: 'divider',
                    backgroundColor:
                      selectedMsgId === m.id ? 'action.selected' : undefined,
                    '&:hover': { backgroundColor: 'action.hover' },
                    px: 2,
                    py: 0.5,
                  }}
                >
                  {/* Header row */}
                  <Box
                    sx={{
                      display: 'flex',
                      gap: 1,
                      alignItems: 'center',
                      mb: 0.25,
                    }}
                  >
                    <Typography
                      variant="caption"
                      sx={{ color: 'text.secondary' }}
                    >
                      {fmtTime(m.time)}
                    </Typography>
                    <Chip
                      size="small"
                      label={m.direction === 'rx' ? 'RX' : 'TX'}
                      color={m.direction === 'rx' ? 'primary' : 'secondary'}
                      sx={{ height: 18, fontSize: '0.6rem' }}
                    />
                    <Typography
                      variant="caption"
                      sx={{
                        color: m.direction === 'rx' ? '#3D6FD6' : '#8B5CF6',
                        fontWeight: 600,
                        fontFamily: 'monospace',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {m.channel}
                    </Typography>
                  </Box>
                  {/* 全量 JSON payload（始终展开） */}
                  <Box sx={{ fontFamily: 'monospace', fontSize: '0.72rem' }}>
                    <JsonTree data={m.payload} defaultDepth={3} />
                  </Box>
                </Box>
              ))
            )}
          </Box>
        </Card>

        {/* --- Right: detail + publish ----------------------------- */}
        <Card
          sx={{
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {/* --- Detail --- */}
          <CardContent sx={{ flexShrink: 0, py: 1.5, px: 2 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
              消息详情
            </Typography>
          </CardContent>
          <Divider />
          <Box sx={{ flex: 1, overflow: 'auto', p: 2 }}>
            {selectedMsg ? (
              <MsgDetail msg={selectedMsg} />
            ) : (
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ py: 2, textAlign: 'center' }}
              >
                点击左侧消息查看详情
              </Typography>
            )}
          </Box>

          <Divider />

          {/* --- Publish panel --- */}
          <Box sx={{ flexShrink: 0, p: 2 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
              发送消息
            </Typography>

            {/* Mode selector */}
            <FormControl size="small" fullWidth sx={{ mb: 1 }}>
              <InputLabel>发布模式</InputLabel>
              <Select
                size="small"
                label="发布模式"
                value={publishMode}
                onChange={e => setPublishMode(e.target.value as PublishMode)}
              >
                <MenuItem value="device_event">
                  1. 模拟设备 → 上报平台 (event)
                </MenuItem>
                <MenuItem value="platform_cmd">
                  2. 模拟平台 → 下发设备 (cmd)
                </MenuItem>
                <MenuItem value="custom">3. 自定义（不套外壳）</MenuItem>
              </Select>
            </FormControl>

            {/* Channel — 总是可编辑 */}
            <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
              <TextField
                size="small"
                label="发布频道"
                value={publishChannel}
                onChange={e => setPublishChannel(e.target.value)}
                sx={{ flex: 1 }}
                inputProps={{
                  sx: { fontFamily: 'monospace', fontSize: '0.8rem' },
                }}
              />
              <Tooltip title="恢复默认频道">
                <IconButton size="small" onClick={resetPublishChannel}>
                  <OpenInNewIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            </Box>

            {/* Message type — 模式 1/2 时显示 */}
            {publishMode !== 'custom' && (
              <FormControl size="small" sx={{ minWidth: 120, mb: 1 }}>
                <InputLabel>消息类型</InputLabel>
                <Select
                  size="small"
                  label="消息类型"
                  value={publishMessageType}
                  onChange={e => setPublishMessageType(Number(e.target.value))}
                >
                  <MenuItem value={1}>JSON (1)</MenuItem>
                  <MenuItem value={2}>Binary (2, 待实现)</MenuItem>
                </Select>
              </FormControl>
            )}

            {/* Payload editor — label 根据模式变化 */}
            <TextField
              fullWidth
              size="small"
              multiline
              minRows={5}
              maxRows={12}
              label={
                publishMode === 'custom'
                  ? 'Payload (原始 JSON，不套外壳)'
                  : 'Payload (业务数据，自动套外壳)'
              }
              value={publishPayload}
              onChange={e => setPublishPayload(e.target.value)}
              sx={{ fontFamily: 'monospace', fontSize: '0.78rem', mb: 1 }}
              slotProps={{
                input: { sx: { fontFamily: 'monospace', fontSize: '0.78rem' } },
              }}
            />

            {/* 外壳预览提示 — 模式 1/2 时显示 */}
            {publishMode !== 'custom' ? (
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ mb: 1, display: 'block', lineHeight: 1.5 }}
              >
                将自动封装为：
                <Box
                  component="pre"
                  sx={{
                    fontFamily: 'monospace',
                    fontSize: '0.65rem',
                    mt: 0.25,
                    p: 0.75,
                    bgcolor: 'action.hover',
                    borderRadius: 0.5,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {JSON.stringify(
                    {
                      channel: publishChannel || '{channel}',
                      data: {
                        connection_id:
                          initialClientId ||
                          monitorClientId ||
                          '{connection_id}',
                        event_id: 'monitor-{timestamp}-{rand}',
                        device_id: deviceId || '{device_id}',
                        message_type: publishMessageType,
                        payload: '{用户输入}',
                        success: true,
                      },
                    },
                    null,
                    2
                  )}
                </Box>
              </Typography>
            ) : (
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ mb: 1, display: 'block' }}
              >
                自定义模式：channel = 你输入的频道，data = 你输入的
                JSON，原样发送。
              </Typography>
            )}

            <Button
              fullWidth
              variant="contained"
              size="small"
              startIcon={<SendIcon />}
              disabled={publishing || !connected}
              onClick={doPublish}
            >
              {publishing ? '发布中...' : connected ? '发布' : '未连接'}
            </Button>
          </Box>
        </Card>
      </Box>
    </Box>
  )
}

// ---------------------------------------------------------------------------
// MsgDetail 组件
// ---------------------------------------------------------------------------

function MsgDetail({ msg }: { msg: MonitorPublication }) {
  const [copied, setCopied] = useState(false)

  const copyPayload = async () => {
    try {
      await navigator.clipboard.writeText(stringifyPayload(msg.payload))
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* ignore */
    }
  }

  return (
    <Box>
      {/* Metadata */}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 2 }}>
        <DetailChip label="时间" value={fmtTime(msg.time)} />
        <DetailChip label="Channel" value={msg.channel} mono />
        <DetailChip
          label="Direction"
          value={msg.direction === 'rx' ? 'RX 接收' : 'TX 发送'}
        />
        {msg.message_type !== undefined && (
          <DetailChip label="message_type" value={String(msg.message_type)} />
        )}
        {msg.success !== undefined && (
          <DetailChip label="success" value={String(msg.success)} />
        )}
        <DetailChip
          label="大小"
          value={fmtBytes(new Blob([stringifyPayload(msg.payload)]).size)}
        />
      </Box>

      {/* Payload (shell stripped!) */}
      <Box sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ fontWeight: 600 }}
        >
          Payload
        </Typography>
        <Tooltip title="复制 Payload">
          <IconButton size="small" onClick={copyPayload}>
            {copied ? (
              <ClearIcon fontSize="small" />
            ) : (
              <ContentCopyIcon fontSize="small" />
            )}
          </IconButton>
        </Tooltip>
      </Box>
      <Paper
        variant="outlined"
        sx={{ p: 1.5, fontFamily: 'monospace', fontSize: '0.75rem' }}
      >
        <pre
          style={{
            margin: 0,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            maxHeight: 300,
            overflow: 'auto',
          }}
        >
          {stringifyPayload(msg.payload)}
        </pre>
      </Paper>

      {/* Fallback: show raw if payload is suspiciously non-destructured */}
      {msg.raw !== undefined && msg.raw !== msg.payload && (
        <Box sx={{ mt: 2 }}>
          <Typography variant="caption" color="text.secondary">
            原始内容
          </Typography>
          <Paper
            variant="outlined"
            sx={{
              p: 1.5,
              fontFamily: 'monospace',
              fontSize: '0.7rem',
              opacity: 0.7,
              mt: 0.5,
            }}
          >
            <pre
              style={{
                margin: 0,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
                maxHeight: 150,
                overflow: 'auto',
              }}
            >
              {stringifyPayload(msg.raw)}
            </pre>
          </Paper>
        </Box>
      )}
    </Box>
  )
}

function DetailChip({
  label,
  value,
  mono,
}: {
  label: string
  value: string
  mono?: boolean
}) {
  return (
    <Chip
      size="small"
      label={
        <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center' }}>
          <span style={{ opacity: 0.6 }}>{label}:</span>
          <span
            style={{
              fontFamily: mono ? 'monospace' : undefined,
              maxWidth: 160,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {value}
          </span>
        </Box>
      }
      variant="outlined"
    />
  )
}

// ---------------------------------------------------------------------------
// JsonTree — 递归 JSON tree 组件
// ---------------------------------------------------------------------------

function JsonTree({
  data,
  defaultDepth = 1,
}: {
  data: unknown
  defaultDepth?: number
}) {
  return <JsonNode value={data} depth={0} defaultDepth={defaultDepth} isRoot />
}

function JsonNode({
  value,
  depth,
  defaultDepth,
  isRoot,
  keyName,
}: {
  value: unknown
  depth: number
  defaultDepth: number
  isRoot?: boolean
  keyName?: string
}) {
  // Array / Object — 可展开收缩
  const isArray = Array.isArray(value)
  const prefix = isArray ? '[' : '{'
  const suffix = isArray ? ']' : '}'
  const items = isArray
    ? (value as unknown[]).map((v, i) => ({ key: String(i), value: v }))
    : Object.entries(value as Record<string, unknown>).map(([k, v]) => ({
        key: k,
        value: v,
      }))

  // 默认第一层展开，更深层收缩
  const [open, setOpen] = useState(depth < defaultDepth)

  // 单行紧凑预览 — 收缩状态显示
  const collapsedPreview = useMemo(() => {
    const maxItems = 3
    const shown = items.slice(0, maxItems)
    const inner = shown.map(({ key, value: v }) => {
      if (isArray) {
        return previewValue(v)
      }
      return `${quoteKey(key)}: ${previewValue(v)}`
    })
    let s = inner.join(', ')
    if (items.length > maxItems) s += `, ... (+${items.length - maxItems})`
    return s
  }, [items, isArray])

  const children = items.length

  // 原子类型 — 直接一行显示 key: value
  if (value === null || value === undefined) {
    return (
      <Box sx={{ display: 'inline' }}>
        {keyName !== undefined && (
          <span style={{ color: '#D4D4D4' }}>{quoteKey(keyName)}: </span>
        )}
        <span style={{ color: '#569CD6' }}>null</span>
      </Box>
    )
  }
  if (typeof value === 'boolean') {
    return (
      <Box sx={{ display: 'inline' }}>
        {keyName !== undefined && (
          <span style={{ color: '#D4D4D4' }}>{quoteKey(keyName)}: </span>
        )}
        <span style={{ color: '#569CD6' }}>{String(value)}</span>
      </Box>
    )
  }
  if (typeof value === 'number') {
    return (
      <Box sx={{ display: 'inline' }}>
        {keyName !== undefined && (
          <span style={{ color: '#D4D4D4' }}>{quoteKey(keyName)}: </span>
        )}
        <span style={{ color: '#B5CEA8' }}>{String(value)}</span>
      </Box>
    )
  }
  if (typeof value === 'string') {
    return (
      <Box sx={{ display: 'inline' }}>
        {keyName !== undefined && (
          <span style={{ color: '#D4D4D4' }}>{quoteKey(keyName)}: </span>
        )}
        <span style={{ color: '#CE9178' }}>{JSON.stringify(value)}</span>
      </Box>
    )
  }

  return (
    <Box>
      {/* 首行：keyName { [ */}
      <Box
        onClick={() => setOpen(o => !o)}
        sx={{
          display: 'flex',
          alignItems: 'center',
          cursor: 'pointer',
          gap: 0.25,
          '&:hover': { backgroundColor: 'rgba(255,255,255,0.04)' },
          px: 0.5,
          mx: -0.5,
          borderRadius: 0.5,
        }}
      >
        {keyName !== undefined && !isRoot && (
          <span style={{ color: '#9CDCFE' }}>{quoteKey(keyName)}</span>
        )}
        {open ? (
          <KeyboardArrowDownIcon
            fontSize="inherit"
            sx={{ opacity: 0.6, width: 14, height: 14 }}
          />
        ) : (
          <KeyboardArrowRightIcon
            fontSize="inherit"
            sx={{ opacity: 0.6, width: 14, height: 14 }}
          />
        )}
        <span style={{ color: '#D4D4D4' }}>{prefix}</span>
        {!open && (
          <>
            <span style={{ color: '#808080', opacity: 0.75 }}>
              {' '}
              {collapsedPreview}{' '}
            </span>
            <span style={{ color: '#D4D4D4' }}>{suffix}</span>
            {!isRoot && (
              <span
                style={{
                  color: '#808080',
                  fontSize: '0.7rem',
                  marginLeft: 0.5,
                }}
              >
                {children} items
              </span>
            )}
          </>
        )}
      </Box>

      {/* 展开的子节点 */}
      {open && children > 0 && (
        <Box sx={{ pl: 2, borderLeft: 1, borderColor: 'divider', ml: 1 }}>
          {items.map(({ key, value: v }) => (
            <Box key={key} sx={{ py: 0.1 }}>
              <JsonNode
                value={v}
                depth={depth + 1}
                defaultDepth={defaultDepth}
                keyName={isArray ? undefined : key}
              />
              <span style={{ color: '#808080' }}>,</span>
            </Box>
          ))}
        </Box>
      )}

      {/* 结束行 */}
      {open && (
        <Box sx={{ pl: 1 }}>
          <span style={{ color: '#D4D4D4' }}>{suffix}</span>
        </Box>
      )}
    </Box>
  )
}

function quoteKey(k: string): string {
  // 数字 key（数组 index）不加引号
  if (/^\d+$/.test(k)) return k
  return `"${k}"`
}

function previewValue(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'boolean' || typeof v === 'number') return String(v)
  if (typeof v === 'string') {
    const escaped = JSON.stringify(v)
    if (escaped.length > 40) return escaped.slice(0, 37) + '...'
    return escaped
  }
  if (Array.isArray(v)) return `Array(${v.length})`
  if (typeof v === 'object') return `Object{${Object.keys(v as object).length}}`
  return String(v)
}
