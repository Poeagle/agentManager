import { useEffect, useState } from 'react';
import { phoneLayout } from '../lib/phone-workspace';

export function usePhoneTable() {
  const [media] = useState(() => window.matchMedia?.(phoneLayout));
  const [phone, setPhone] = useState(media?.matches ?? false);
  useEffect(() => {
    if (!media) return;
    const resize = () => setPhone(media.matches);
    media.addEventListener('change', resize);
    return () => media.removeEventListener('change', resize);
  }, [media]);
  return phone;
}
