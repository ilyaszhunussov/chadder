// The chat widget UI (spec: "Card and bot messages", Figma "Website widget").
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import { ApiError, UserChangedError, type ChadderClient } from './api.js'
import {
  applyEvent,
  afterSend,
  canEnd,
  emptyChat,
  fromConversation,
  pendingFor,
  statusLine,
  systemText,
  unreadCount,
  uuid,
  type ChatState,
  type PendingSend,
} from './state.js'
import { textsFor, type Texts } from './texts.js'
import type { Attachment, FormField, Message, WidgetSettings } from './types.js'

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']

export function App({ client }: { client: ChadderClient }) {
  const [settings, setSettings] = useState<WidgetSettings | null>(null)
  const [chat, setChat] = useState<ChatState>(emptyChat)
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [formNeeded, setFormNeeded] = useState(false)
  const [locale, setLocale] = useState('en')
  const [lastSeen, setLastSeen] = useState<string | null>(() => client.lastSeen())
  const t = textsFor(locale)
  const bodyRef = useRef<HTMLDivElement>(null)
  // FR-31: the draft being sent and its id, reused if the same draft is sent again after a failure.
  const pending = useRef<PendingSend | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let cancelled = false
    client
      .start()
      .then(({ widget, conversation, formNeeded, locale }) => {
        if (cancelled) return
        setLocale(locale)
        setSettings(widget)
        setFormNeeded(formNeeded)
        setChat(fromConversation(conversation))
        client.connect(
          (event) => setChat((s) => applyEvent(s, event)),
          // After a reconnect, catch up on anything missed while offline.
          () => void client.current().then((c) => c && setChat((s) => (s.conversationId === c.id ? { ...s, ...fromConversation(c), notes: s.notes } : fromConversation(c)))),
        )
      })
      // No session (for example, no valid identity token): the widget stays hidden (FR-7).
      .catch(() => undefined)
    return () => {
      cancelled = true
      client.stop()
    }
  }, [client])

  // FR-27: whatever the open panel shows counts as seen.
  const newest = chat.messages.at(-1)?.id ?? null
  useEffect(() => {
    if (open && newest && newest !== lastSeen) {
      client.markSeen(newest)
      setLastSeen(newest)
    }
  }, [open, newest])
  const unread = open ? 0 : unreadCount(chat.messages, lastSeen)

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight })
  }, [chat.messages.length, chat.notes.length, open, confirmEnd])

  const send = useCallback(async () => {
    const message = text.trim()
    if ((!message && !file) || busy) return
    setBusy(true)
    setError(null)
    const attempt = pendingFor(pending.current, message, file ? `${file.name}:${file.size}:${file.lastModified}` : null, uuid)
    pending.current = attempt
    try {
      const ids = file ? [(await client.upload(file)).attachmentId] : []
      const { conversation } = await client.send(message, ids, attempt.clientMessageId)
      pending.current = null
      setChat((s) => afterSend(s, conversation))
      setText('')
      setFile(null)
    } catch (e) {
      const code = e instanceof ApiError ? e.code : ''
      setError(code === 'rate_limited' ? t.tooFast : code === 'file_too_large' ? t.tooLarge : t.failed)
    } finally {
      setBusy(false)
    }
  }, [client, text, file, busy])

  // FR-35: the website's user may have changed without a page reload; check before showing the chat.
  const openPanel = useCallback(async () => {
    try {
      await client.verifyUser()
    } catch (e) {
      if (e instanceof UserChangedError) return // the widget starts over for the new user
    }
    setOpen(true)
  }, [client])

  const endChat = useCallback(async () => {
    setConfirmEnd(false)
    await client.end().catch(() => undefined)
    // The closing message and "finished" arrive over the live connection; ask once in case it is down.
    setChat((s) => ({ ...s, status: 'finished' }))
  }, [client])

  if (!settings) return null

  const side = settings.position === 'left' ? 'left' : 'right'
  const style = { '--accent': settings.color } as Record<string, string>

  if (!open) {
    return (
      <div class={`root ${side}`} style={style} lang={locale}>
        <button class="launcher" aria-label={unread ? `${t.open} · ${t.newMessages}: ${unread}` : t.open} onClick={() => void openPanel()}>
          <ChatIcon />
          {unread > 0 && <span class="badge">{unread > 9 ? '9+' : unread}</span>}
        </button>
      </div>
    )
  }

  return (
    <div class={`root ${side}`} style={style} lang={locale}>
      <div class="panel" role="dialog" aria-label={t.title}>
        <div class="header">
          <div class="titles">
            <div class="title">{t.title}</div>
            <div class="status">{statusLine(chat, t)}</div>
          </div>
          {canEnd(chat) && !confirmEnd && <button onClick={() => setConfirmEnd(true)}>{t.endChat}</button>}
          <button class="x" aria-label={t.close} onClick={() => setOpen(false)}>
            ×
          </button>
        </div>

        <div class="body" ref={bodyRef}>
          {confirmEnd ? (
            <div class="confirm">
              <div class="q">{t.endTitle}</div>
              <div class="a">{t.endBody}</div>
              <div class="row">
                <button class="cancel" onClick={() => setConfirmEnd(false)}>
                  {t.cancel}
                </button>
                <button class="danger" onClick={endChat}>
                  {t.endChat}
                </button>
              </div>
            </div>
          ) : formNeeded ? (
            <ContactForm
              t={t}
              fields={settings.anonymousForm}
              onSubmit={async (values) => {
                const session = await client.start(values)
                setFormNeeded(session.formNeeded)
              }}
            />
          ) : (
            <>
              <div class="spacer" />
              <div class="author">{t.greetingAuthor}</div>
              <div class="bubble them">{settings.greeting ?? t.greeting}</div>
              <Timeline chat={chat} client={client} t={t} />
              {chat.status === 'new' && chat.messages.length > 0 && <div class="pill">{t.waiting}</div>}
            </>
          )}
        </div>

        {file && <div class="chip">📎 {file.name}</div>}
        {error && <div class="error">{error}</div>}
        <div class="composer" hidden={formNeeded}>
          <textarea
            rows={1}
            placeholder={t.placeholder}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
          />
          <input
            ref={fileRef}
            type="file"
            hidden
            onChange={(e) => setFile((e.target as HTMLInputElement).files?.[0] ?? null)}
          />
          <button class="icon" aria-label={t.attach} title={t.attach} onClick={() => fileRef.current?.click()}>
            <ClipIcon />
          </button>
          <button class="send" disabled={busy || (!text.trim() && !file)} onClick={() => void send()}>
            {t.send}
          </button>
        </div>
        {settings.privacyPolicyUrl && (
          <div class="footer">
            <a href={settings.privacyPolicyUrl} target="_blank" rel="noopener noreferrer">
              {t.privacy}
            </a>
          </div>
        )}
      </div>
    </div>
  )
}

/** FR-29: contact fields before the first message in anonymous mode. */
function ContactForm({
  t,
  fields,
  onSubmit,
}: {
  t: Texts
  fields: FormField[]
  onSubmit: (values: Record<string, string>) => Promise<void>
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  return (
    <form
      class="contact"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setFailed(false)
        try {
          await onSubmit(values)
        } catch {
          setFailed(true)
        } finally {
          setBusy(false)
        }
      }}
    >
      <div class="spacer" />
      <p>{t.formIntro}</p>
      {fields.map((f) => (
        <label key={f.key}>
          <span>
            {f.label}
            {f.required && ' *'}
          </span>
          <input
            type={(f.key.toLowerCase().includes('email') ? 'email' : 'text') as 'text'}
            required={f.required}
            maxLength={200}
            value={values[f.key] ?? ''}
            onInput={(e) => setValues({ ...values, [f.key]: (e.target as HTMLInputElement).value })}
          />
        </label>
      ))}
      {failed && <div class="error">{t.formInvalid}</div>}
      <button class="send" type="submit" disabled={busy}>
        {t.startChat}
      </button>
    </form>
  )
}

function Timeline({ chat, client, t }: { chat: ChatState; client: ChadderClient; t: Texts }) {
  const items: preact.JSX.Element[] = []
  const notesAfter = (id: string | null) =>
    chat.notes.filter((n) => n.afterMessageId === id).map((n) => (
      <div key={n.id} class="pill accent">
        {t.joined(n.name)}
      </div>
    ))
  items.push(...notesAfter(null))
  let lastAuthor = ''
  for (const m of chat.messages) {
    items.push(<MessageView key={m.id} message={m} client={client} t={t} showAuthor={m.authorType === 'operator' && lastAuthor !== `op:${m.operatorName}`} />)
    lastAuthor = m.authorType === 'operator' ? `op:${m.operatorName}` : m.authorType
    items.push(...notesAfter(m.id))
  }
  return <>{items}</>
}

function MessageView({ message, client, t, showAuthor }: { message: Message; client: ChadderClient; t: Texts; showAuthor: boolean }) {
  if (message.authorType === 'system') return <div class="system">{systemText(message, t)}</div>
  const mine = message.authorType === 'visitor'
  // A photo without text shows as the photo itself, without a coloured bubble around it.
  const mediaOnly = !message.text && message.attachments.length > 0 && message.attachments.every((a) => IMAGE_TYPES.includes(a.mimeType))
  return (
    <>
      {showAuthor && message.operatorName && <div class="author">{message.operatorName}</div>}
      <div class={`bubble ${mine ? 'me' : 'them'}${mediaOnly ? ' media' : ''}`}>
        {message.text}
        {message.editedAt && !mine && <span class="edited"> · {t.edited}</span>}
        {message.attachments.map((a) => (
          <FileView key={a.id} file={a} client={client} />
        ))}
      </div>
    </>
  )
}

function FileView({ file, client }: { file: Attachment; client: ChadderClient }) {
  const [url, setUrl] = useState<string | null>(null)
  const isImage = IMAGE_TYPES.includes(file.mimeType)
  useEffect(() => {
    if (!isImage) return
    let revoked = false
    let made: string | null = null
    client.fileUrl(file.id).then((u) => {
      made = u
      if (!revoked) setUrl(u)
    }).catch(() => undefined)
    return () => {
      revoked = true
      if (made) URL.revokeObjectURL(made)
    }
  }, [file.id])

  const download = async () => {
    const href = url ?? (await client.fileUrl(file.id))
    const a = document.createElement('a')
    a.href = href
    a.download = file.filename
    a.click()
  }

  if (isImage && url) return <img class="thumb" src={url} alt={file.filename} onClick={() => void download()} />
  return (
    <div>
      <button class="file" onClick={() => void download()}>
        📎 {file.filename}
      </button>
    </div>
  )
}

const ChatIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12z" />
  </svg>
)

const ClipIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21.4 11.1l-8.5 8.5a5 5 0 0 1-7.1-7.1l8.5-8.5a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-2.8-2.8l7.8-7.8" />
  </svg>
)
