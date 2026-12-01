import { listChats } from '../../../core/chats/read'
import { defineApiHandler, failureBody, recipientText } from '../../utils/respond'

export default defineApiHandler((event, caller, core) => {
  const result = listChats(core, caller, { clientAddress: event.context.clientAddress ?? null })
  if (!result.ok) return failureBody(event, result)
  return { chats: result.chats.map(chat => ({ id: recipientText(chat) })), anyone: result.anyone }
})
