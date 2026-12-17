import { initializeLanguage } from './language'
import '@fontsource-variable/geist'
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'
import { registerTeamWebApp } from './teamWebApp'
import { initializeMobileNative } from './mobileNative'
import { MobileAppUpdateCenter } from './components/MobileAppUpdates'
import { applyTextSize, readTextSize } from './textSize'

initializeLanguage()
applyTextSize(readTextSize())
void initializeMobileNative().catch(() => undefined)

if (import.meta.env.PROD) registerTeamWebApp()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
    <MobileAppUpdateCenter />
  </React.StrictMode>,
)
