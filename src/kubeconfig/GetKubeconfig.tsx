import { useState } from 'react'
import { kubeconfigNamespace } from './localConfig'

export default function GetKubeconfig({ config }: { config: string }) {
  const [notice, setNotice] = useState('')
  const filename = 'ok-oidc-poc.kubeconfig'
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(config)
      setNotice('Kubeconfig copied.')
    } catch {
      setNotice('Clipboard unavailable. Use Download.')
    }
  }

  return <details className="panel kubeconfig-panel">
    <summary>Get Kubeconfig</summary>
    <p>Development only · Namespace <code>{kubeconfigNamespace}</code></p>
    <p>Install <a href="https://github.com/int128/kubelogin#setup">int128/kubelogin</a> with <code>kubectl krew install oidc-login</code> or <code>brew install int128/kubelogin/kubelogin</code>.</p>
    <p>Run <code>kubectl --kubeconfig ./{filename} get pods</code>. Sign in through the browser. Kubernetes checks access and kubelogin stores credentials in your OS keyring.</p>
    <div className="title-actions">
      <a className="secondary-button" download={filename} href={`data:application/json;charset=utf-8,${encodeURIComponent(config)}`}>Download</a>
      <button className="secondary-button" onClick={copy} type="button">Copy</button>
    </div>
    <div role="status">{notice}</div>
  </details>
}
