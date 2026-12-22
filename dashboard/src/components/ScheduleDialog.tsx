import { createContext, useContext, useState, type ComponentProps, type ReactNode } from 'react';
import { Dialog } from './Dialog';
import './ScheduledTasksPanel.css';

// Keep the user's chosen size as the list, task and nested editors replace one another.
const WindowSize = createContext<{ maximized: boolean; toggle: () => void } | null>(null);

export function ScheduleWindows({ children }: { children: ReactNode }) {
  const [maximized, setMaximized] = useState(false);
  return (
    <WindowSize.Provider value={{ maximized, toggle: () => setMaximized(value => !value) }}>
      {children}
    </WindowSize.Provider>
  );
}

export function ScheduleDialog({ className = '', ...props }: ComponentProps<typeof Dialog>) {
  const size = useContext(WindowSize);
  if (!size) {
    return <ScheduleWindows><ScheduleDialog {...props} className={className} /></ScheduleWindows>;
  }
  return (
    <Dialog
      {...props}
      className={'schedule-window ' + className}
      appearance="manager"
      size="image"
      width={1180}
      maximized={size.maximized}
      onToggleMaximized={size.toggle}
    />
  );
}
