import { app } from 'electron'
import { startDesktop } from './desktopApp.js'

void startDesktop().catch(error => {
  console.error('SynBeat desktop could not start:', error instanceof Error ? error.message : 'unknown error')
  app.exit(1)
})
