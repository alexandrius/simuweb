import ReactDOM from 'react-dom/client'
import '@xterm/xterm/css/xterm.css'
import './styles.css'
import { App } from './App'

// StrictMode is intentionally omitted: its development double-mount would start
// the single-shot QEMU/Emscripten runtime twice in one page.
ReactDOM.createRoot(document.getElementById('root')!).render(<App />)
