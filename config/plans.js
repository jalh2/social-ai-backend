const USAGE_LIMITS_ENFORCED = process.env.ENFORCE_USAGE_LIMITS === 'true'

const DEFAULT_PLAN_ID = 'free'

/**
 * Declarative plan & usage quota catalog.
 * Payment processing (e.g., Stripe) and hard quota enforcement are intentionally
 * deferred — flip ENFORCE_USAGE_LIMITS=true once billing webhooks are live.
 */
const PLANS = {
  free: {
    id: 'free',
    name: 'Starter',
    tagline: 'Everything you need to test your creator workflow.',
    monthlyPriceUsd: 0,
    badge: 'Current Default',
    limits: {
      niches: 2,
      apifyCrawls: 15,
      scriptGenerations: 20,
      viralAnalyses: 15,
      thumbnailGenerations: 15,
      clipDownloads: 25
    },
    features: [
      'Multi-niche source discovery',
      'Mode A & Mode B AI scripts',
      'In-browser teleprompter & recording studio',
      'Style-match thumbnail studio'
    ]
  },
  creator: {
    id: 'creator',
    name: 'Creator',
    tagline: 'For consistent solo creators publishing weekly across platforms.',
    monthlyPriceUsd: 29,
    badge: 'Popular',
    limits: {
      niches: 10,
      apifyCrawls: 150,
      scriptGenerations: 200,
      viralAnalyses: 150,
      thumbnailGenerations: 120,
      clipDownloads: 250
    },
    features: [
      'Up to 10 custom Niche Profiles',
      'High-volume social outlier tracking',
      'Unlimited Creator Face Kit presets',
      'Priority AI script & thumbnail generation'
    ]
  },
  pro: {
    id: 'pro',
    name: 'Studio Pro',
    tagline: 'Built for high-output channels, teams, and multi-niche agencies.',
    monthlyPriceUsd: 79,
    badge: 'Scale',
    limits: {
      niches: -1, // -1 denotes unlimited
      apifyCrawls: 1000,
      scriptGenerations: 1000,
      viralAnalyses: 1000,
      thumbnailGenerations: 600,
      clipDownloads: -1
    },
    features: [
      'Unlimited Niche Profiles & tracked sources',
      'Maximum social outlier discovery throughput',
      'Bulk script variations & style briefs',
      'Dedicated team billing & priority support'
    ]
  }
}

const getPlanById = (planId) => PLANS[planId] || PLANS[DEFAULT_PLAN_ID]

module.exports = {
  PLANS,
  DEFAULT_PLAN_ID,
  USAGE_LIMITS_ENFORCED,
  getPlanById
}
