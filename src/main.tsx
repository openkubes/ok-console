import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { applyBrandingToDocument, applyNeutralDocument, brandingFailed } from './branding/branding'
import { BrandingProvider } from './branding/BrandingContext'
import BrandingFailure from './branding/BrandingFailure'
import { DeploymentPolicyProvider } from './deploymentPolicy'
import { readInstallation } from './installation'
import { AddOnEnablementProvider } from './addons/enablement'
import { TerminalEnrollment, terminalEnrollmentHash } from './enrollment/TerminalEnrollment'
import './styles.css'

const root = createRoot(document.getElementById('root')!)
const { branding: { branding, status, errors }, policy, addOns } = readInstallation()

if (brandingFailed(status)) {
  console.error(`Branding ${status}: the Console is not shown with a different brand.`, errors)
  applyNeutralDocument()
  root.render(<BrandingFailure errors={errors} onRetry={() => window.location.reload()}/>)
} else {
  applyBrandingToDocument(branding)
  const hash = window.location.hash
  root.render(
    <StrictMode>
      <DeploymentPolicyProvider policy={policy}>
        <BrandingProvider branding={branding}>
          <AddOnEnablementProvider enabled={addOns}>
            {policy.enrollmentAvailable && hash.startsWith(terminalEnrollmentHash) ? <TerminalEnrollment hash={hash}/> : <App />}
          </AddOnEnablementProvider>
        </BrandingProvider>
      </DeploymentPolicyProvider>
    </StrictMode>,
  )
}
