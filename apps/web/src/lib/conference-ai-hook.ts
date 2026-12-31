import {
  fetchServerSentEvents,
  useChat,
  createChatClientOptions,
} from '@tanstack/ai-react';

export const useConferenceChat = (speakerSlug?: string, talkSlug?: string) => {
  const chatOptions = createChatClientOptions({
    connection: fetchServerSentEvents('/api/remy-chat', {
      body: {
        speakerSlug,
        talkSlug,
      },
    }),
    threadId: 'conference-assistant',
  });

  return useChat(chatOptions);
};

export type ConferenceChatMessages = ReturnType<
  typeof useConferenceChat
>['messages'];
