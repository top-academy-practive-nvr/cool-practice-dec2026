import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError, request } from './api'
import { useRoute, type Route } from './route'
import { useChatMessages, type Message } from './useChatMessages'

type User = { id: number; username: string; email?: string; privileges: number }
type Chat = { id: number; title: string | null; created_at: string; type: 'private' | 'group'; owner_id: number; members: User[]; last_message?: Message | null }
type Session = { token: string; expires_in: number; user: User }
type ListState = 'idle' | 'loading' | 'ready' | 'error'

function saveSession(session: Session) {
  localStorage.setItem('messenger_token', session.token)
  localStorage.setItem('messenger_user', JSON.stringify(session.user))
}

function readSession(): Session | null {
  const token = localStorage.getItem('messenger_token')
  const stored = localStorage.getItem('messenger_user')
  if (!token || !stored) return null
  try {
    const user: User = JSON.parse(stored)
    return typeof user?.id === 'number' ? { token, user, expires_in: 21600 } : null
  } catch { return null }
}

function isSilentError(error: unknown) {
  return (error instanceof ApiError && error.sessionExpired) || (error instanceof Error && error.name === 'AbortError')
}

function passwordByteLength(value: string) { return new TextEncoder().encode(value).length }
function initials(name: string) { return name.slice(0, 2).toUpperCase() }
function time(value?: string) { return value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '' }

function Avatar({ name, small = false }: { name: string; small?: boolean }) {
  const colors = ['#6d5dfc', '#168c85', '#d47b48', '#3978c8', '#b35ca7']
  const color = colors[name.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % colors.length]
  return <span className={`avatar ${small ? 'avatar-small' : ''}`} style={{ background: color }}>{initials(name)}</span>
}

function App() {
  const [session, setSession] = useState(readSession)
  const { route, navigate } = useRoute()
  const authMode = route.screen === 'register' ? 'register' : 'login'
  const chatId = route.screen === 'chat' ? route.id : route.screen === 'people' ? route.from : undefined
  const showPeople = route.screen === 'people'
  const [authForm, setAuthForm] = useState({ username: '', password: '', email: '' })
  const [authError, setAuthError] = useState('')
  const [busy, setBusy] = useState(false)
  const [chats, setChats] = useState<Chat[]>([])
  const [chatsState, setChatsState] = useState<ListState>('idle')
  const [users, setUsers] = useState<User[]>([])
  const [usersState, setUsersState] = useState<ListState>('idle')
  const [chatDetails, setChatDetails] = useState<{ token: string; chat: Chat } | null>(null)
  const [chatError, setChatError] = useState<{ id: number; token: string } | null>(null)
  const [detailsVersion, refreshDetails] = useState(0)
  const [draft, setDraft] = useState('')
  const [search, setSearch] = useState('')
  const [peopleSearch, setPeopleSearch] = useState('')
  const [addingTo, setAddingTo] = useState<number | null>(null)
  const [showAdmin, setShowAdmin] = useState(false)
  const [adminTarget, setAdminTarget] = useState<User | null>(null)
  const [adminCreate, setAdminCreate] = useState(false)
  const [showProfile, setShowProfile] = useState(false)
  const [showDetails, setShowDetails] = useState(true)
  const [mobileDetails, setMobileDetails] = useState(false)
  const [newGroup, setNewGroup] = useState(false)
  const [groupTitle, setGroupTitle] = useState('')
  const [selectedUsers, setSelectedUsers] = useState<number[]>([])
  const [chatBusy, setChatBusy] = useState(false)
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null)
  const [editing, setEditing] = useState<number | null>(null)
  const [editText, setEditText] = useState('')
  const preserveScroll = useRef(false)
  const messagesEnd = useRef<HTMLDivElement>(null)
  const afterLogin = useRef<Route | null>(null)
  const backgroundErrors = useRef(new Map<string, number>())
  const action = useRef<AbortController | null>(null)
  const usersRequest = useRef(0)
  const chatsRequest = useRef<{ token: string } | null>(null)
  const token = session?.token
  const tokenRef = useRef(token)
  const passwordUpdate = useRef<{ token: string; unauthorized?: string } | null>(null)
  const me = session?.user
  const isAdmin = me?.privileges === 1
  const activeChat = chatDetails && chatDetails.token === token && chatDetails.chat.id === chatId ? chatDetails.chat : null
  const showAddMember = addingTo !== null && activeChat?.id === addingTo && activeChat.type === 'group'
  const showUsers = showPeople || showAddMember
  const needsUsers = showUsers || newGroup || showAdmin

  const setNotice = (message: string) => setToast({ message, error: false })
  const reportError = useCallback((error: unknown, background = false) => {
    if (isSilentError(error)) return
    const message = error instanceof Error ? error.message : 'Не удалось выполнить запрос.'
    if (background) {
      const now = Date.now()
      for (const [text, last] of backgroundErrors.current) {
        if (now - last >= 30000) backgroundErrors.current.delete(text)
      }
      if (backgroundErrors.current.has(message)) return
      backgroundErrors.current.set(message, now)
    }
    setToast({ message, error: true })
  }, [])

  const logout = useCallback(() => {
    afterLogin.current = null
    tokenRef.current = undefined
    chatsRequest.current = null
    passwordUpdate.current = null
    backgroundErrors.current.clear()
    localStorage.removeItem('messenger_token'); localStorage.removeItem('messenger_user')
    setSession(null); setChats([]); setUsers([]); setChatsState('idle'); setUsersState('idle')
    setChatDetails(null); setChatError(null); setToast(null); setAuthError(''); setAuthForm(form => ({ ...form, password: '' }))
    setShowAdmin(false); setAdminTarget(null); setAdminCreate(false); setShowProfile(false); setNewGroup(false)
    setGroupTitle(''); setSelectedUsers([]); setAddingTo(null); setPeopleSearch(''); setSearch('')
    navigate({ screen: 'login' }, true)
  }, [navigate])

  const expireSession = useCallback((expired: string, message: string) => {
    if (tokenRef.current !== expired) return
    if (passwordUpdate.current?.token === expired) {
      passwordUpdate.current.unauthorized = message
      return
    }
    logout()
    setToast({ message, error: true })
  }, [logout])

  useLayoutEffect(() => {
    const handleUnauthorized = (event: Event) => {
      const { token: expired, message } = (event as CustomEvent<{ token: string; message: string }>).detail
      expireSession(expired, message)
    }
    window.addEventListener('messenger:unauthorized', handleUnauthorized)
    return () => window.removeEventListener('messenger:unauthorized', handleUnauthorized)
  }, [expireSession])

  useLayoutEffect(() => {
    if (!token && route.screen !== 'login' && route.screen !== 'register') {
      if (route.screen === 'chat' || route.screen === 'people') afterLogin.current = route
      navigate({ screen: 'login' }, true)
    } else if (token && (route.screen === 'login' || route.screen === 'register' || !window.location.hash)) {
      const next = afterLogin.current ?? { screen: 'chats' }
      afterLogin.current = null
      navigate(next, true)
    }
  }, [token, route, navigate])

  useLayoutEffect(() => {
    // Cancel old operations on browser Back/Forward as well as button navigation.
    // oxlint-disable-next-line react/set-state-in-effect -- Reset the outgoing screen's dialogs before paint.
    setChatBusy(false)
    setNewGroup(false)
    setAddingTo(null)
    return () => {
      action.current?.abort()
      action.current = null
    }
  }, [route.screen, chatId, token])

  useLayoutEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- A draft/editor belongs to the previous chat visit.
    setDraft(''); setEditing(null); setMobileDetails(false)
    preserveScroll.current = false
  }, [chatId, token])

  const loadChats = useCallback(async (mode: 'initial' | 'poll' | 'refresh' = 'refresh') => {
    if (!token || tokenRef.current !== token) return
    // Initialization and polling must not supersede an active load.
    if (mode !== 'refresh' && chatsRequest.current?.token === token) return
    const background = mode === 'poll'
    const pending = { token }
    chatsRequest.current = pending
    if (!background) setChatsState(state => state === 'ready' ? state : 'loading')
    const signal = AbortSignal.timeout(15000)
    try {
      const result = await request<Chat[]>('/chats', token, { signal })
      if (tokenRef.current !== token || chatsRequest.current !== pending) return
      setChats(result); setChatsState('ready')
    } catch (error) {
      if (tokenRef.current !== token || chatsRequest.current !== pending) return
      setChatsState(state => state === 'ready' ? state : 'error')
      reportError(signal.aborted ? new Error('Сервер не ответил вовремя. Попробуйте ещё раз.') : error, background)
    } finally {
      if (chatsRequest.current === pending) chatsRequest.current = null
    }
  }, [token, reportError])

  const loadUsers = useCallback(async () => {
    if (!token || tokenRef.current !== token) return
    const seq = ++usersRequest.current
    setUsersState('loading')
    try {
      const result = await request<User[]>('/users', token)
      if (tokenRef.current !== token || usersRequest.current !== seq) return
      setUsers(result); setUsersState('ready')
    } catch (error) {
      if (tokenRef.current !== token || usersRequest.current !== seq) return
      setUsersState('error')
      reportError(error)
    }
  }, [token, reportError])

  useEffect(() => {
    if (!token) return
    // oxlint-disable-next-line react/set-state-in-effect -- Start the initial network load and mark it pending.
    void loadChats('initial')
    const timer = window.setInterval(() => void loadChats('poll'), 5000)
    return () => window.clearInterval(timer)
  }, [token, loadChats])

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Opening the picker starts a new network load.
    if (needsUsers) void loadUsers()
  }, [needsUsers, loadUsers])

  useLayoutEffect(() => {
    if (!token || chatId === undefined) return
    const controller = new AbortController()
    // oxlint-disable-next-line react/set-state-in-effect -- Clear the preceding load error while retrying.
    setChatError(null)
    void request<Chat>(`/chats?id=${chatId}`, token, { signal: controller.signal }).then(chat => {
      if (!controller.signal.aborted && tokenRef.current === token) setChatDetails({ token, chat })
    }).catch(error => {
      if (controller.signal.aborted || tokenRef.current !== token) return
      setChatDetails(null); setChatError({ id: chatId, token }); reportError(error)
    })
    return () => controller.abort()
  }, [token, chatId, detailsVersion, reportError])

  const onPrepend = useCallback(() => { preserveScroll.current = true }, [])
  const { messages, loading, loadFailed, reload, hasOlder, olderLoading, loadOlder, sendMessage: postMessage, updateMessage, deleteMessage, pendingIds } = useChatMessages({
    chatId: activeChat?.id, token, userId: me?.id, isAdmin, onError: reportError, onPrepend,
  })
  useEffect(() => {
    if (preserveScroll.current) { preserveScroll.current = false; return }
    messagesEnd.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, activeChat?.id])

  function openPeople() {
    setPeopleSearch('')
    navigate({ screen: 'people', from: chatId })
  }

  function closeUsers() {
    if (showAddMember) { setAddingTo(null); return }
    if (route.screen === 'people' && window.history.state?.peopleOpenedInApp) window.history.back()
    else navigate({ screen: 'chats' }, true)
  }

  function openAddMember() {
    if (activeChat?.type !== 'group') return
    setPeopleSearch(''); setAddingTo(activeChat.id)
  }

  async function handleAuth(event: FormEvent) {
    event.preventDefault(); setAuthError(''); setToast(null); setBusy(true)
    if (authMode === 'register' && (passwordByteLength(authForm.password) < 8 || passwordByteLength(authForm.password) > 72)) { setAuthError('Пароль должен занимать от 8 до 72 байт'); setBusy(false); return }
    try {
      if (authMode === 'register') {
        await request<User>('/users', undefined, { method: 'POST', body: JSON.stringify(authForm) })
        navigate({ screen: 'login' }, true); setNotice('Аккаунт создан. Теперь войдите.'); setAuthForm(form => ({ ...form, password: '' }))
      } else {
        const { username, password } = authForm
        const result = await request<Session>('/auth/login', undefined, { method: 'POST', body: JSON.stringify({ username, password }) })
        saveSession(result); tokenRef.current = result.token; setSession(result)
        setAuthForm(form => ({ ...form, password: '' }))
      }
    } catch (error) { reportError(error) } finally { setBusy(false) }
  }

  async function runChatAction(run: (signal: AbortSignal) => Promise<void>) {
    if (action.current) return
    const controller = new AbortController()
    action.current = controller
    setChatBusy(true)
    try { await run(controller.signal) }
    catch (error) {
      if (!controller.signal.aborted) reportError(error)
    } finally {
      if (action.current === controller) { action.current = null; setChatBusy(false) }
    }
  }

  async function openPrivate(user: User) {
    if (!token || !me || user.id === me.id) return
    await runChatAction(async signal => {
      if (showAddMember && activeChat) {
        await request('/chats/members', token, { method: 'POST', signal, body: JSON.stringify({ chat_id: activeChat.id, user_id: user.id }) })
        signal.throwIfAborted(); refreshDetails(v => v + 1); setAddingTo(null); setNotice('Участник добавлен'); void loadChats(); return
      }
      const created = await request<{ id: number }>('/chats', token, { method: 'POST', signal, body: JSON.stringify({ type: 'private', member_ids: [user.id] }) })
      signal.throwIfAborted(); setSearch(''); navigate({ screen: 'chat', id: created.id }); void loadChats()
    })
  }

  async function createGroup(event: FormEvent) {
    event.preventDefault()
    const title = groupTitle.trim()
    if (!token || !title || selectedUsers.length === 0) return
    await runChatAction(async signal => {
      const created = await request<{ id: number }>('/chats', token, { method: 'POST', signal, body: JSON.stringify({ type: 'group', title, member_ids: selectedUsers }) })
      signal.throwIfAborted(); setNewGroup(false); setSelectedUsers([]); setGroupTitle('')
      navigate({ screen: 'chat', id: created.id }); void loadChats()
    })
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault()
    if (!draft.trim()) return
    if (await postMessage(draft)) { setDraft(current => current === draft ? '' : current); void loadChats() }
  }

  async function saveMessage(id: number) {
    if (await updateMessage(id, editText)) setEditing(current => current === id ? null : current)
  }

  async function confirmDeleteMessage(id: number) {
    if (window.confirm('Удалить сообщение?')) await deleteMessage(id)
  }


  async function updateProfile(event: FormEvent) {
    event.preventDefault(); if (!token || !me) return
    const form = event.currentTarget as HTMLFormElement
    const data = new FormData(form)
    const body: Record<string, string> = {}
    for (const key of ['username', 'email', 'password']) { const value = String(data.get(key) || ''); if (value && value !== (key === 'username' ? me.username : key === 'email' ? (me.email || '') : '')) body[key] = value }
    if (!Object.keys(body).length) { setShowProfile(false); setNotice('Нет изменений'); return }
    const newPassword = body.password
    if (newPassword && (passwordByteLength(newPassword) < 8 || passwordByteLength(newPassword) > 72)) { setNotice('Пароль должен занимать от 8 до 72 байт'); return }
    if (passwordUpdate.current) return
    const rotation: { token: string; unauthorized?: string } | null = newPassword ? { token } : null
    if (rotation) passwordUpdate.current = rotation
    try {
      const signal = rotation ? AbortSignal.timeout(15000) : undefined
      const result = await request<User & { token?: string; password_version?: number }>(`/users?id=${me.id}`, token, { method: 'PATCH', signal, body: JSON.stringify(body) })
      const { token: renewedToken, ...updatedUser } = result
      const next = { token: renewedToken || token, user: { ...me, ...updatedUser } }
      if (tokenRef.current !== token) return
      const updatedSession = { ...next, expires_in: 21600 }
      saveSession(updatedSession); tokenRef.current = next.token; setSession(updatedSession); setShowProfile(false); setNotice('Профиль обновлён')
    } catch (error) { reportError(error) }
    finally {
      if (rotation && passwordUpdate.current === rotation) {
        passwordUpdate.current = null
        // The old password can be invalidated before its replacement token reaches the browser.
        if (rotation.unauthorized) expireSession(rotation.token, rotation.unauthorized)
      }
    }
  }

  async function renameChat() {
    if (!token || !activeChat || activeChat.type !== 'group' || (activeChat.owner_id !== me?.id && !isAdmin)) return
    const title = window.prompt('Новое название группы', activeChat.title || '')
    if (title === null || !title.trim()) return
    await runChatAction(async signal => {
      await request(`/chats?id=${activeChat.id}`, token, { method: 'PATCH', signal, body: JSON.stringify({ title: title.trim().slice(0, 64) }) })
      signal.throwIfAborted(); refreshDetails(v => v + 1); void loadChats(); setNotice('Название группы обновлено')
    })
  }

  async function removeMember(user: User) {
    if (!token || !activeChat || !me) return
    if (user.id !== me.id && activeChat.owner_id !== me.id && !isAdmin) return
    if (activeChat.type === 'group' && user.id === activeChat.owner_id) {
      reportError(new Error('Владелец не может выйти из группы. Чтобы выйти, удалите чат.'))
      return
    }
    const confirm = activeChat.type === 'private' ? 'Завершить диалог?' : user.id === me.id ? 'Выйти из группы?' : `Убрать ${user.username} из группы?`
    if (!window.confirm(confirm)) return
    await runChatAction(async signal => {
      await request(`/chats/members?chat_id=${activeChat.id}&user_id=${user.id}`, token, { method: 'DELETE', signal })
      signal.throwIfAborted()
      if (user.id === me.id) {
        setChatDetails(null); navigate({ screen: 'chats' }, true)
        setNotice(activeChat.type === 'private' ? 'Диалог завершён' : 'Вы вышли из группы')
      } else { refreshDetails(v => v + 1); setNotice('Участник удалён') }
      void loadChats()
    })
  }

  async function deleteChat() {
    if (!token || !activeChat || (activeChat.owner_id !== me?.id && !isAdmin)) return
    if (!window.confirm('Удалить чат вместе со всеми сообщениями?')) return
    await runChatAction(async signal => {
      await request(`/chats?id=${activeChat.id}`, token, { method: 'DELETE', signal })
      signal.throwIfAborted(); setChatDetails(null); navigate({ screen: 'chats' }, true); void loadChats(); setNotice('Чат удалён')
    })
  }


  async function adminUpdateUser(event: FormEvent) {
    event.preventDefault(); if (!token || (!adminTarget && !adminCreate)) return
    const data = new FormData(event.currentTarget as HTMLFormElement)
    const body: Record<string, string | number> = {}
    const username = String(data.get('username') || '').trim()
    const email = String(data.get('email') || '').trim()
    const password = String(data.get('password') || '')
    const privileges = Number(data.get('privileges'))
    if (password && (passwordByteLength(password) < 8 || passwordByteLength(password) > 72)) { setNotice('Пароль должен занимать от 8 до 72 байт'); return }
    if (adminCreate) {
      if (username) body.username = username
      if (email) body.email = email
      if (password) body.password = password
      body.privileges = privileges
    } else if (adminTarget) {
      if (username && username !== adminTarget.username) body.username = username
      if (email && email !== (adminTarget.email || '')) body.email = email
      if (password) body.password = password
      if (privileges !== adminTarget.privileges) body.privileges = privileges
    }
    if (!Object.keys(body).length) { setAdminTarget(null); setAdminCreate(false); return }
    try {
      if (adminCreate) await request('/users', token, { method: 'POST', body: JSON.stringify(body) })
      else if (adminTarget) await request(`/users?id=${adminTarget.id}`, token, { method: 'PATCH', body: JSON.stringify(body) })
      setAdminTarget(null); setAdminCreate(false); await loadUsers(); setNotice(adminCreate ? 'Пользователь создан' : 'Данные пользователя обновлены')
    } catch (error) { reportError(error) }
  }

  async function adminDeleteUser(user: User) {
    if (!token || me?.privileges !== 1 || !window.confirm(`Удалить пользователя ${user.username}? Это также удалит его сообщения и принадлежащие ему группы.`)) return
    try {
      await request(`/users?id=${user.id}`, token, { method: 'DELETE' })
      await loadUsers(); await loadChats()
      if (activeChat?.members.some(member => member.id === user.id)) refreshDetails(v => v + 1)
      setNotice('Пользователь удалён')
    } catch (error) { reportError(error) }
  }

  async function deleteAccount() {
    if (!token || !me || !window.confirm('Удалить аккаунт без возможности восстановления?')) return
    try { await request(`/users?id=${me.id}`, token, { method: 'DELETE' }); logout() }
    catch (error) { reportError(error) }
  }

  const filteredChats = useMemo(() => chats.filter(chat => {
    const name = chat.type === 'private' ? chat.members.find(member => member.id !== me?.id)?.username || 'Личный чат' : chat.title || 'Группа'
    return name.toLowerCase().includes(search.toLowerCase())
  }), [chats, search, me?.id])
  const filteredUsers = users.filter(user => user.id !== me?.id && user.username.toLowerCase().includes(peopleSearch.toLowerCase()) && (!showAddMember || !activeChat?.members.some(member => member.id === user.id)))
  const chatName = (chat: Chat) => chat.type === 'private' ? chat.members.find(member => member.id !== me?.id)?.username || 'Личный чат' : chat.title || 'Группа'

  const toastView = toast && <div className="toast">
    <span role={toast.error ? 'alert' : 'status'}>{toast.message}</span>
    <button type="button" aria-label="Закрыть уведомление" onClick={() => setToast(null)}>×</button>
  </div>
  const usersLoading = usersState === 'loading' || usersState === 'idle'
  const usersFeedback = usersLoading ? <p className="empty-list" role="status">Загружаем пользователей…</p>
    : usersState === 'error' ? <div className="empty-list">Не удалось загрузить пользователей.<br/><button className="secondary-button" type="button" onClick={() => void loadUsers()}>Повторить</button></div> : null
  const detailFailed = chatError?.id === chatId && chatError?.token === token

  if (!session) return <main className="auth-page"><div className="auth-glow glow-one"/><div className="auth-glow glow-two"/><section className="auth-card"><div className="brand brand-auth brand-auth-word">MESSENGER</div><p className="eyebrow">ВАШЕ ПРОСТРАНСТВО ДЛЯ ОБЩЕНИЯ</p><h1>{authMode === 'login' ? 'С возвращением' : 'Создать аккаунт'}</h1><p className="auth-subtitle">{authMode === 'login' ? 'Продолжайте разговор там, где остановились.' : 'Присоединяйтесь к своим людям.'}</p><form onSubmit={handleAuth} className="auth-form"><label>Имя пользователя<input required minLength={3} maxLength={32} autoComplete="username" value={authForm.username} onChange={e => setAuthForm({ ...authForm, username: e.target.value })} placeholder="например, alex"/></label>{authMode === 'register' && <label>Email<input required type="email" maxLength={254} value={authForm.email} onChange={e => setAuthForm({ ...authForm, email: e.target.value })} placeholder="you@example.com"/></label>}<label>Пароль<input required type="password" maxLength={72} autoComplete={authMode === 'login' ? 'current-password' : 'new-password'} value={authForm.password} onChange={e => setAuthForm({ ...authForm, password: e.target.value })} placeholder="8–72 байта"/></label>{authError && <p className="form-error">{authError}</p>}<button className="primary-button" disabled={busy}>{busy ? 'Подождите…' : authMode === 'login' ? 'Войти' : 'Создать аккаунт'} <span>↗</span></button></form><p className="auth-switch">{authMode === 'login' ? 'Впервые здесь?' : 'Уже есть аккаунт?'} <button onClick={() => { navigate({ screen: authMode === 'login' ? 'register' : 'login' }); setAuthError(''); setToast(null) }}>{authMode === 'login' ? 'Создать аккаунт' : 'Войти'}</button></p></section><div className="auth-caption">MESSENGER</div>{toastView}</main>

  return <main className="app-shell">
    <aside className="rail">
      <button className={`rail-button ${showPeople ? '' : 'active'}`} title="Сообщения" aria-label="Сообщения" onClick={() => navigate({ screen: 'chats' })}>▤</button>
      <button className={`rail-button ${showPeople ? 'active' : ''}`} title="Контакты" aria-label="Контакты" onClick={openPeople}>♙</button>
      <button className="rail-button" title="Создать группу" aria-label="Создать группу" onClick={() => setNewGroup(true)}>⊞</button>
      <div className="rail-spacer" />
      <button className="rail-button" title="Настройки профиля" aria-label="Настройки профиля" onClick={() => setShowProfile(true)}>⚙</button>
      <button className="rail-user" title="Профиль" onClick={() => setShowProfile(true)}><Avatar name={me?.username || 'Me'} small/></button>
    </aside>

    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="brand-word">MESSENGER</div>
        <button className="round-button" title="Новый диалог" onClick={openPeople}>＋</button>
      </div>
      <div className="sidebar-tabs">
        <button className={showPeople ? undefined : 'selected'} onClick={() => navigate({ screen: 'chats' })}>Сообщения <span>{filteredChats.length}</span></button>
        <button onClick={openPeople}>Контакты</button>
      </div>
      <label className="search-box"><span>⌕</span><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Поиск диалогов"/><kbd>⌘ K</kbd></label>
      <div className="list-label">ВСЕ ДИАЛОГИ <span>{filteredChats.length}</span></div>
      <div className="chat-list">
        {filteredChats.map(chat => {
          const name = chatName(chat)
          const selected = chatId === chat.id
          return <button key={chat.id} className={`chat-item ${selected ? 'current' : ''}`} aria-current={selected ? 'page' : undefined} onClick={() => navigate({ screen: 'chat', id: chat.id })}>
            <span className="avatar-wrap"><Avatar name={name}/></span>
            <span className="chat-copy"><b>{name}</b><small>{chat.last_message?.text || (chat.type === 'group' ? `${chat.members.length} участников` : 'Начните общение')}</small></span>
            <span className="chat-meta"><small>{time(chat.last_message?.sent_at || chat.created_at)}</small></span>
          </button>
        })}
        {chatsState === 'idle' || chatsState === 'loading' ? <div className="empty-list" role="status">Загружаем диалоги…</div>
          : chatsState === 'error' ? <div className="empty-list">Не удалось загрузить диалоги.<br/><button className="secondary-button" onClick={() => void loadChats()}>Повторить</button></div>
          : filteredChats.length === 0 && <div className="empty-list">Здесь пока тихо.<br/>Начните новый диалог.</div>}
      </div>
      <div className="sidebar-bottom"><div className="workspace-card"><span className="workspace-icon">M</span><div><b>Рабочее пространство</b><small>{me?.username || 'Ваш аккаунт'}</small></div></div></div>
    </aside>
    <section className={`conversation${chatId !== undefined ? ' conversation-selected' : ''}`}>
      {activeChat ? <>
        <header className="conversation-header">
          <button className="icon-button mobile-back" aria-label="К списку диалогов" onClick={() => navigate({ screen: 'chats' })}>←</button>
          <div className="header-person"><Avatar name={chatName(activeChat)}/><div><h2>{chatName(activeChat)}</h2><p>{activeChat.type === 'group' ? `${activeChat.members.length} участников` : 'Личный диалог'}</p></div></div>
          <div className="header-actions">
            <button className="icon-button" title="Информация" onClick={() => window.matchMedia('(max-width: 1250px)').matches ? setMobileDetails(current => !current) : setShowDetails(current => !current)}>ⓘ</button>
            {activeChat.type === 'group' && <button className="icon-button" title="Добавить участника" disabled={chatBusy} onClick={openAddMember}>＋</button>}
          </div>
        </header>
        <div className="message-area">
          <div className="message-date"><span>НАЧАЛО ПЕРЕПИСКИ</span></div>
          {hasOlder && <button className="load-older" onClick={() => void loadOlder()} disabled={olderLoading}>{olderLoading ? 'Загружаем…' : '↑ Загрузить предыдущие сообщения'}</button>}
          {messages.map(message => {
            const mine = message.user_id === me?.id
            const canManage = mine || isAdmin
            const pending = pendingIds.has(message.id)
            const author = activeChat.members.find(member => member.id === message.user_id)?.username || 'Пользователь'
            return <div key={message.id} className={`message-row ${mine ? 'mine' : ''}`}>
              {!mine && <Avatar name={author} small/>}
              <div className="message-content">
                {!mine && <span className="message-author">{author}</span>}
                {editing === message.id ? <div className="edit-box">
                  <textarea aria-label="Текст сообщения" value={editText} maxLength={4000} disabled={pending} onChange={e => setEditText(e.target.value)}/>
                  <div><button disabled={pending} onClick={() => setEditing(null)}>Отмена</button><button disabled={pending || !editText.trim()} onClick={() => void saveMessage(message.id)}>Сохранить</button></div>
                </div> : <div className="bubble"><p>{message.text}</p><span className="message-time">{time(message.sent_at)} {message.edited_at && <i>изменено</i>}</span></div>}
                {pending && <small className="message-pending" role="status">Ждём подтверждения…</small>}
                {canManage && editing !== message.id && <div className="message-tools">
                  <button disabled={pending} onClick={() => { setEditing(message.id); setEditText(message.text) }}>Изменить</button>
                  <button disabled={pending} onClick={() => void confirmDeleteMessage(message.id)}>Удалить</button>
                </div>}
              </div>
            </div>
          })}
          <div ref={messagesEnd}/>
          {loading && <p className="empty-list" role="status">Загружаем сообщения…</p>}
          {loadFailed && <div className="empty-list">Не удалось загрузить сообщения.<br/><button className="secondary-button" onClick={() => void reload()}>Повторить</button></div>}
          {!loading && !loadFailed && messages.length === 0 && <div className="empty-conversation"><div className="empty-icon">✦</div><h3>Здесь начинается история</h3><p>Отправьте первое сообщение, чтобы начать разговор.</p></div>}
        </div>
        <form className="composer" onSubmit={sendMessage}><input value={draft} maxLength={4000} onChange={e => setDraft(e.target.value)} placeholder={`Написать ${chatName(activeChat)}…`}/><span className="composer-hint">Enter ↵</span><button className="send-button" disabled={!draft.trim()} title="Отправить">➤</button></form>
      </> : chatId !== undefined ? <div className="welcome-state">
        {detailFailed ? <><h2>Не удалось открыть чат</h2><button className="secondary-button" onClick={() => refreshDetails(v => v + 1)}>Повторить</button></> : <p role="status">Загружаем чат…</p>}
        <button className="secondary-button" onClick={() => navigate({ screen: 'chats' })}>К списку диалогов</button>
      </div> : <div className="welcome-state"><div className="welcome-orbit"><span>✦</span><i/><b/></div><p className="eyebrow">ВАШЕ ПРОСТРАНСТВО</p><h1>Все важные<br/><em>разговоры</em> — здесь.</h1><p>Выберите диалог или найдите человека,<br/>с которым хочется пообщаться.</p><button className="primary-button" onClick={openPeople}>Найти собеседника <span>↗</span></button></div>}
    </section>
    {activeChat && (showDetails || mobileDetails) && <aside className={`details-panel${showDetails ? '' : ' details-desktop-hidden'}${mobileDetails ? ' details-mobile-open' : ''}`}>
      <div className="details-header"><span>ИНФОРМАЦИЯ</span><button className="icon-button" aria-label="Закрыть информацию о чате" onClick={() => {
        if (window.matchMedia('(max-width: 1250px)').matches) setMobileDetails(false)
        else setShowDetails(false)
      }}>×</button></div>
      <div className="details-profile"><Avatar name={chatName(activeChat)}/><h3>{chatName(activeChat)}</h3><p>{activeChat.type === 'group' ? 'Групповой чат' : 'Личный чат'}</p></div>
      <div className="details-section">
        <div className="details-section-title">УЧАСТНИКИ <span>{activeChat.members.length}</span></div>
        {activeChat.members.map(member => <div className="member-row" key={member.id}>
          <Avatar name={member.username} small/><span>{member.username}{member.id === me?.id ? ' (вы)' : ''}</span>
          {member.id === activeChat.owner_id && <small>владелец</small>}
          {activeChat.type === 'group' && member.id !== activeChat.owner_id && (member.id === me?.id || activeChat.owner_id === me?.id || isAdmin) && <button className="member-remove" title={member.id === me?.id ? 'Выйти' : 'Убрать участника'} aria-label={member.id === me?.id ? 'Выйти' : `Убрать участника: ${member.username}`} disabled={chatBusy} onClick={() => void removeMember(member)}>×</button>}
        </div>)}
      </div>
      <div className="details-section"><div className="details-section-title">О ЧАТЕ</div><div className="info-line"><span>Тип</span><b>{activeChat.type === 'group' ? 'Группа' : 'Личный чат'}</b></div><div className="info-line"><span>Сообщений</span><b>{messages.length}</b></div><div className="info-line"><span>Создан</span><b>{new Date(activeChat.created_at).toLocaleDateString('ru-RU')}</b></div></div>
      {activeChat.type === 'private' && <div className="details-section"><button className="text-action danger" disabled={chatBusy} onClick={() => me && void removeMember(me)}>Завершить диалог</button></div>}
      {activeChat.type === 'group' && <div className="details-section">
        <button className="text-action" disabled={chatBusy} onClick={openAddMember}>＋ Добавить участника</button>
        {activeChat.owner_id === me?.id && <p className="owner-hint">Владелец не может выйти из группы. Если группа больше не нужна, удалите чат.</p>}
        {(activeChat.owner_id === me?.id || isAdmin) && <>
          <button className="text-action" disabled={chatBusy} onClick={() => void renameChat()}>✎ Переименовать группу</button>
          <button className="text-action danger" disabled={chatBusy} onClick={() => void deleteChat()}>Удалить группу</button>
        </>}
      </div>}
    </aside>}
    {showUsers && !newGroup && <div className="modal-backdrop" onClick={closeUsers}>
      <section className="modal" role="dialog" aria-modal="true" aria-labelledby="people-title" onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape') closeUsers() }}>
        <div className="modal-head"><div><span className="eyebrow">ВАШ КРУГ</span><h2 id="people-title">{showAddMember ? 'Добавить участника' : 'Найти людей'}</h2></div><button className="icon-button" aria-label="Закрыть список людей" onClick={closeUsers}>×</button></div>
        <label className="search-box modal-search"><span>⌕</span><input autoFocus value={peopleSearch} onChange={e => setPeopleSearch(e.target.value)} placeholder="Поиск по имени пользователя"/></label>
        <div className="user-results">{usersFeedback ?? <>
          {filteredUsers.map(user => <button key={user.id} className="user-result" disabled={chatBusy} onClick={() => void openPrivate(user)}><Avatar name={user.username}/><span><b>{user.username}</b><small>{user.privileges === 1 ? 'Администратор' : 'В Messenger'}</small></span><span className="result-arrow">↗</span></button>)}
          {filteredUsers.length === 0 && <p className="empty-list">Пользователи не найдены.</p>}
        </>}</div>
        {!showAddMember && <button className="secondary-button" disabled={chatBusy} onClick={() => setNewGroup(true)}>＋ Создать групповой чат</button>}
      </section>
    </div>}
    {newGroup && <div className="modal-backdrop" onClick={() => { if (!chatBusy) setNewGroup(false) }}>
      <section className="modal" role="dialog" aria-modal="true" aria-labelledby="group-title" onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape' && !chatBusy) setNewGroup(false) }}>
        <div className="modal-head"><div><span className="eyebrow">НОВОЕ ПРОСТРАНСТВО</span><h2 id="group-title">Создать группу</h2></div><button className="icon-button" aria-label="Закрыть создание группы" disabled={chatBusy} onClick={() => setNewGroup(false)}>×</button></div>
        <form onSubmit={createGroup}>
          <label className="modal-label">Название группы<input required autoFocus maxLength={64} value={groupTitle} disabled={chatBusy} onChange={e => setGroupTitle(e.target.value)} placeholder="Например, Команда проекта"/></label>
          <p className="modal-label">Добавить участников</p>
          <div className="user-results selection-list">{usersFeedback ?? users.filter(user => user.id !== me?.id).map(user => <label className="user-result" key={user.id}><Avatar name={user.username}/><span><b>{user.username}</b><small>Пользователь</small></span><input type="checkbox" checked={selectedUsers.includes(user.id)} disabled={chatBusy} onChange={e => setSelectedUsers(current => e.target.checked ? [...current, user.id] : current.filter(id => id !== user.id))}/></label>)}</div>
          <button className="primary-button" disabled={chatBusy || usersState !== 'ready' || !groupTitle.trim() || selectedUsers.length === 0}>Создать группу <span>↗</span></button>
        </form>
      </section>
    </div>}
    {showProfile && me && <div className="modal-backdrop" onClick={() => setShowProfile(false)}><section className="modal" onClick={e => e.stopPropagation()}><div className="modal-head"><div><span className="eyebrow">АККАУНТ</span><h2>Ваш профиль</h2></div><button className="icon-button" onClick={() => setShowProfile(false)}>×</button></div><div className="profile-summary"><Avatar name={me.username}/><div><b>{me.username}</b><small>{me.privileges === 1 ? 'Администратор' : 'Участник Messenger'}</small></div></div><form className="profile-form" onSubmit={updateProfile}><label>Имя пользователя<input name="username" minLength={3} maxLength={32} defaultValue={me.username}/></label><label>Email<input name="email" type="email" maxLength={254} defaultValue={me.email || ''}/></label><label>Новый пароль<input name="password" type="password" maxLength={72} placeholder="Оставьте пустым, чтобы не менять"/></label><button className="primary-button">Сохранить изменения <span>↗</span></button></form><button className="logout-button" onClick={logout}>Выйти из аккаунта ↗</button><button className="text-action danger" onClick={() => void deleteAccount()}>Удалить мой аккаунт</button>{me.privileges === 1 && <button className="secondary-button" onClick={() => { setShowProfile(false); setShowAdmin(true) }}>Управление пользователями ↗</button>}</section></div>}
    {showAdmin && me?.privileges === 1 && <div className="modal-backdrop" onClick={() => setShowAdmin(false)}><section className="modal admin-modal" onClick={e => e.stopPropagation()}><div className="modal-head"><div><span className="eyebrow">АДМИНИСТРИРОВАНИЕ</span><h2>Пользователи</h2></div><button className="icon-button" onClick={() => setShowAdmin(false)}>×</button></div><button className="secondary-button" onClick={() => setAdminCreate(true)}>＋ Создать пользователя</button><div className="user-results">{usersFeedback ?? users.map(user => <div className="user-result admin-user" key={user.id}><Avatar name={user.username}/><span><b>{user.username}</b><small>{user.email || 'Email скрыт'} · {user.privileges === 1 ? 'Администратор' : 'Пользователь'}</small></span><button className="member-remove" title="Редактировать" onClick={() => { setAdminCreate(false); setAdminTarget(user) }}>✎</button>{user.id !== me.id && <button className="member-remove" title="Удалить" onClick={() => void adminDeleteUser(user)}>×</button>}</div>)}</div></section></div>}
    {(adminTarget || adminCreate) && <div className="modal-backdrop" onClick={() => { setAdminTarget(null); setAdminCreate(false) }}><section className="modal" onClick={e => e.stopPropagation()}><div className="modal-head"><div><span className="eyebrow">АДМИНИСТРАТОР</span><h2>{adminCreate ? 'Создать пользователя' : 'Изменить пользователя'}</h2></div><button className="icon-button" onClick={() => { setAdminTarget(null); setAdminCreate(false) }}>×</button></div><form className="profile-form" onSubmit={adminUpdateUser}><label>Имя пользователя<input name="username" required minLength={3} maxLength={32} defaultValue={adminTarget?.username || ''}/></label><label>Email<input name="email" required type="email" maxLength={254} defaultValue={adminTarget?.email || ''}/></label><label>{adminCreate ? 'Пароль' : 'Сбросить пароль'}<input name="password" type="password" required={adminCreate} maxLength={72} placeholder="Пароль (8–72 байта)"/></label><label>Права<select name="privileges" defaultValue={adminTarget?.privileges ?? 0}><option value="0">Пользователь</option><option value="1">Администратор</option></select></label><button className="primary-button">Сохранить изменения ↗</button></form></section></div>}
    {toastView}
  </main>
}

export default App
