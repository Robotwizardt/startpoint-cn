import React from "react"
import ReactDOM from "react-dom/client"
import App from "./App"
import "./styles.css"

window.addEventListener(
    "touchstart",
    () => { document.documentElement.classList.add("has-touch") },
    { once: true, passive: true },
)

ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
        <App />
    </React.StrictMode>,
)
