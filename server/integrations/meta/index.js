import { registerIntegration } from "../manager.js";
import { getRequestedScopes } from "./oauth.js";

registerIntegration({
  id: "meta_ads",
  name: "Meta Ads",
  category: "advertising",
  authType: "oauth2",
  // Derived from oauth.js getRequestedScopes() — the single source — so
  // the env-gated Instagram scopes appear here exactly when (and only
  // when) the authorization URL actually requests them.
  requiredScopes: getRequestedScopes(),
  supportedTools: [
    "list_ad_accounts", "list_campaigns", "create_campaign",
    "update_campaign", "pause_campaign", "resume_campaign", "get_campaign_insights",
  ],
});
