// Onboarding status, checklist, and completion flag.
import { completeOnboarding, onboardingStatus } from "../store/onboarding.js";

export function mountOnboarding(app, memory) {
  app.get("/api/onboarding", (_req, res) => {
    try {
      res.json(onboardingStatus({ telegram: memory.telegram }));
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });
  app.post("/api/onboarding/complete", (_req, res) => {
    try {
      completeOnboarding();
      res.json(onboardingStatus({ telegram: memory.telegram }));
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });
}
