'use client';

import { ChannelManager } from '@/components/ChannelManager';
import { CreatorOnly } from '@/components/CreatorOnly';

export default function StudioLivePage() {
  return (
    <CreatorOnly>
      <h1>Live channels</h1>
      <ChannelManager />
    </CreatorOnly>
  );
}
