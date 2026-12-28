const CHATGPT_HOSTS = new Set(["chatgpt.com", "chat.openai.com"]);

/** The id in a ChatGPT conversation URL. The same conversation can be open under different URLs. */
export function conversationId(value: string): string | undefined {
  if (!URL.canParse(value)) return undefined;
  const { protocol, hostname, pathname } = new URL(value);
  if (protocol !== "https:" || !CHATGPT_HOSTS.has(hostname)) return undefined;
  return /(?:^|\/)c\/([^/]+)/i.exec(pathname)?.[1];
}
