import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react"
import { Bot, LoaderCircle, MessageCircle, NotebookPen, Plus, Send, Trash2, UserRound } from "lucide-react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { api, toErrorMessage } from "@/lib/api"

type Conversation = { id: number; title: string; createdAt: string; updatedAt: string }
type Message = { id: number; conversationId: number; role: "user" | "assistant"; content: string; createdAt: string }

export function AIChatPage() {
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeID, setActiveID] = useState<number | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState("")
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const [savingNote, setSavingNote] = useState(false)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const messageEndRef = useRef<HTMLDivElement>(null)

  const loadMessages = useCallback(async (id: number) => {
    setMessages(await api<Message[]>(`/api/ai/conversations/${id}/messages`))
  }, [])

  const loadConversations = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api<Conversation[]>("/api/ai/conversations")
      setConversations(result)
      if (result.length) {
        const selected = result.find((item) => item.id === activeID) || result[0]
        setActiveID(selected.id)
        await loadMessages(selected.id)
      } else {
        setActiveID(null)
        setMessages([])
      }
    } catch (cause) {
      setError(toErrorMessage(cause, "Failed to load chats"))
    } finally {
      setLoading(false)
    }
  }, [activeID, loadMessages])

  useEffect(() => { void loadConversations() }, [])
  useEffect(() => { messageEndRef.current?.scrollIntoView({ behavior: "smooth" }) }, [messages, sending])

  const selectConversation = async (conversation: Conversation) => {
    setActiveID(conversation.id)
    setError("")
    try { await loadMessages(conversation.id) }
    catch (cause) { setError(toErrorMessage(cause, "Failed to load messages")) }
  }

  const createConversation = async () => {
    setError("")
    try {
      const conversation = await api<Conversation>("/api/ai/conversations", { method: "POST" })
      setConversations((items) => [conversation, ...items])
      setActiveID(conversation.id)
      setMessages([])
      setDraft("")
    } catch (cause) { setError(toErrorMessage(cause, "Failed to create chat")) }
  }

  const deleteConversation = async (conversation: Conversation) => {
    if (!window.confirm(`Delete chat "${conversation.title}" and its messages?`)) return
    try {
      await api<void>(`/api/ai/conversations/${conversation.id}`, { method: "DELETE" })
      const remaining = conversations.filter((item) => item.id !== conversation.id)
      setConversations(remaining)
      if (activeID === conversation.id) {
        setActiveID(null)
        setMessages([])
        if (remaining.length) await selectConversation(remaining[0])
      }
    } catch (cause) { setError(toErrorMessage(cause, "Failed to delete chat")) }
  }

  const send = async () => {
    const content = draft.trim()
    if (!content || sending) return
    setError("")
    setSending(true)
    setDraft("")
    const optimisticMessage: Message = {
      id: -Date.now(),
      conversationId: activeID || 0,
      role: "user",
      content,
      createdAt: new Date().toISOString(),
    }
    setMessages((items) => [...items, optimisticMessage])
    let conversationID = activeID
    try {
      if (!conversationID) {
        const conversation = await api<Conversation>("/api/ai/conversations", { method: "POST" })
        conversationID = conversation.id
        setActiveID(conversationID)
        setConversations((items) => [conversation, ...items])
      }
      const result = await api<{ userMessage: Message; assistantMessage: Message; title: string }>(`/api/ai/conversations/${conversationID}/messages`, { method: "POST", body: JSON.stringify({ content }) })
      setMessages((items) => [...items.map((item) => item.id === optimisticMessage.id ? result.userMessage : item), result.assistantMessage])
      setConversations((items) => items.map((item) => item.id === conversationID ? { ...item, title: result.title, updatedAt: result.assistantMessage.createdAt } : item).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
    } catch (cause) {
      setError(toErrorMessage(cause, "AI response failed. Your prompt may have been saved; please retry."))
      if (conversationID) {
        try {
          const savedMessages = await api<Message[]>(`/api/ai/conversations/${conversationID}/messages`)
          const savedUserMessage = [...savedMessages].reverse().find((item) => item.role === "user" && item.content === content)
          if (savedUserMessage) setMessages((items) => items.map((item) => item.id === optimisticMessage.id ? savedUserMessage : item))
        } catch { /* keep the optimistic message visible */ }
      }
    } finally { setSending(false) }
  }

  const saveAsNote = async () => {
    const conversation = conversations.find((item) => item.id === activeID)
    if (!conversation || messages.length === 0 || savingNote) return
    setSavingNote(true)
    setError("")
    setNotice("")
    const content = messages.map((message) => {
      const heading = message.role === "user" ? "## 我" : "## AI"
      return `${heading}\n\n${message.content.trim()}`
    }).join("\n\n---\n\n")
    try {
      await api("/api/notes", {
        method: "POST",
        body: JSON.stringify({
          title: `AI 对话：${conversation.title}`,
          content,
          format: "markdown",
          tags: "AI 对话",
        }),
      })
      setNotice("对话已保存为笔记")
    } catch (cause) {
      setError(toErrorMessage(cause, "保存为笔记失败"))
    } finally {
      setSavingNote(false)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  return <div className="mx-auto flex h-[calc(100vh-11rem)] min-h-[520px] max-w-6xl overflow-hidden rounded-2xl border border-[#e5e6df] bg-white shadow-[0_12px_36px_-32px_rgba(47,52,40,.35)]">
    <aside className="flex w-60 shrink-0 flex-col border-r border-[#eeefe9] bg-[#fbfbf8] p-3 max-sm:w-16 max-sm:px-2">
      <button onClick={() => void createConversation()} className="flex items-center justify-center gap-2 rounded-xl bg-[#30352a] px-3 py-2.5 text-xs font-medium text-white hover:bg-[#41473a]"><Plus size={15} /><span className="max-sm:hidden">New chat</span></button>
      <div className="mt-3 min-h-0 flex-1 space-y-1 overflow-y-auto">
        {loading ? <div className="flex justify-center py-5"><LoaderCircle size={16} className="animate-spin text-[#8e9287]" /></div> : conversations.map((item) => <div key={item.id} className={`group flex items-center gap-1 rounded-xl px-2.5 py-2 ${activeID === item.id ? "bg-[#e9ece3]" : "hover:bg-white"}`}><button onClick={() => void selectConversation(item)} title={item.title} className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-[#53584d]"><MessageCircle size={14} className="shrink-0 text-[#87917b]" /><span className="truncate max-sm:hidden">{item.title}</span></button><button onClick={() => void deleteConversation(item)} title="Delete chat" aria-label="Delete chat" className="grid size-6 shrink-0 place-items-center rounded-md text-[#a36a5c] opacity-0 hover:bg-[#fff2ef] group-hover:opacity-100 max-sm:opacity-100"><Trash2 size={12} /></button></div>)}
      </div>
      <p className="px-2 pt-2 text-[10px] leading-4 text-[#a0a297] max-sm:hidden">Chats are saved locally</p>
    </aside>
    <section className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-[#eeefe9] px-5"><div className="flex items-center"><Bot size={17} className="mr-2 text-[#7c896f]" /><h1 className="text-sm font-semibold text-[#45493f]">AI Chat</h1></div><button onClick={() => void saveAsNote()} disabled={!messages.length || savingNote || sending} className="flex items-center gap-1.5 rounded-lg border border-[#e5e6df] px-3 py-2 text-xs font-medium text-[#626957] hover:bg-[#f8f9f5] disabled:cursor-default disabled:opacity-40">{savingNote ? <LoaderCircle size={13} className="animate-spin" /> : <NotebookPen size={13} />}{savingNote ? "保存中…" : "保存为笔记"}</button></header>
      {notice && <div className="mx-5 mt-3 rounded-lg border border-[#dfe5d7] bg-[#f4f7f0] px-3 py-2 text-xs text-[#687b58]">{notice}</div>}
      {error && <div className="mx-5 mt-3 rounded-lg border border-[#efd5ce] bg-[#fff5f1] px-3 py-2 text-xs text-[#9b5748]">{error}</div>}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-10">
        {messages.length ? <div className="mx-auto max-w-3xl space-y-6">{messages.map((message) => <article key={message.id} className={`flex gap-3 ${message.role === "user" ? "justify-end" : "justify-start"}`}>{message.role === "assistant" && <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-[#edf0e8] text-[#758469]"><Bot size={16} /></span>}<div className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-7 ${message.role === "user" ? "bg-[#30352a] text-white" : "bg-[#f7f8f4] text-[#45493f]"}`}>{message.role === "assistant" ? <div className="markdown-preview"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml>{message.content}</ReactMarkdown></div> : <div className="whitespace-pre-wrap">{message.content}</div>}</div>{message.role === "user" && <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-[#f0f2ec] text-[#758469]"><UserRound size={16} /></span>}</article>)}{sending && <div className="flex items-center gap-2 text-xs text-[#8e9287]"><Bot size={15} /><LoaderCircle size={14} className="animate-spin" />Thinking?</div>}<div ref={messageEndRef} /></div> : <div className="flex h-full flex-col items-center justify-center text-center"><span className="grid size-12 place-items-center rounded-2xl bg-[#edf0e8] text-[#758469]"><Bot size={23} /></span><h2 className="mt-4 text-lg font-semibold text-[#45493f]">What would you like to talk about?</h2><p className="mt-2 text-sm text-[#898d82]">Chats are saved locally. Configure an AI provider in Settings to get started.</p></div>}
      </div>
      <div className="border-t border-[#eeefe9] p-4 sm:px-8 sm:py-5"><div className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-[#e5e6df] bg-[#fcfcfa] p-2 focus-within:border-[#bdc9b3]"><textarea value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={handleKeyDown} placeholder="Message AI ? Enter to send, Shift+Enter for a new line" rows={2} className="max-h-40 min-h-12 flex-1 resize-y bg-transparent px-2 py-2 text-sm leading-6 text-[#45493f] outline-none placeholder:text-[#a8aa9f]" /><button onClick={() => void send()} disabled={sending || !draft.trim()} aria-label="Send message" title="Send" className="grid size-9 shrink-0 place-items-center rounded-xl bg-[#30352a] text-white hover:bg-[#41473a] disabled:bg-[#e7e9e2] disabled:text-[#a1a398]"><Send size={15} /></button></div></div>
    </section>
  </div>
}
