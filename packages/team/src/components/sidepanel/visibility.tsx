import { createContext, useContext, type ReactNode } from 'react'

const Visibility = createContext(true)
export const usePanelVisible = () => useContext(Visibility)
/** Keep mounted editors and their drafts while pausing hidden tab reads. */
export function PanelVisibility({ visible, children }: { visible: boolean; children: ReactNode }) {
  const parent = usePanelVisible()
  return <Visibility.Provider value={parent && visible}>{children}</Visibility.Provider>
}
