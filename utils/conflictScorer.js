const CONFLICT_GROUPS = [
  {
    tag: 'Beef / Call-Out',
    weight: 3,
    patterns: [
      /\bbeef(?:ing|s)?\b/i,
      /\bdiss(?:es|ed|ing)?\b/i,
      /\bfeud(?:s|ing)?\b/i,
      /\bclaps?\s+back\b/i,
      /\bclapback\b/i,
      /\bfires?\s+back\b/i,
      /\bcalls?\s+out\b/i,
      /\bcalled\s+out\b/i,
      /\bslams?\b/i,
      /\bblasts?\b/i,
      /\broasts?\b/i,
      /\bdrags?\b/i,
      /\bexposes?\b/i,
      /\bexposed\b/i,
      /\bthrows?\s+shade\b/i,
      /\bsubliminal/i,
      /\bshots\s+fired\b/i,
      /\bwar\s+of\s+words\b/i,
      /\bfallout\b/i,
      /\bfalling\s+out\b/i,
      /\bbetray/i,
      /\bsnitch(?:es|ed|ing)?\b/i,
      /\bdisrespect/i,
      /\bconfronts?\b/i,
      /\bgoes?\s+off\b/i,
      /\brips?\b/i,
      /\bmocks?\b/i,
      /\btrolls?\b/i,
      /\bthreatens?\b/i,
      /\bwarns?\b/i,
      /\bpresses?\b/i
    ]
  },
  {
    tag: 'Legal / Arrest',
    weight: 3.5,
    patterns: [
      /\barrest(?:ed|s)?\b/i,
      /\bindict(?:ed|ment)\b/i,
      /\bsued?\b/i,
      /\bsuing\b/i,
      /\blawsuit\b/i,
      /\bdefamation\b/i,
      /\brico\b/i,
      /\bfbi\b/i,
      /\bheld\s+by\s+(?:fbi|police|cops|authorities)\b/i,
      /\bjail(?:ed)?\b/i,
      /\bprison\b/i,
      /\bsentenced\b/i,
      /\bcharged\s+with\b/i,
      /\bwarrant\b/i,
      /\bguilty\b/i,
      /\bsupreme\s+court\b/i,
      /\bloses?\s+(?:another\s+)?(?:bid|appeal|case|lawsuit)\b/i,
      /\bcustody\b/i,
      /\bmugshot\b/i,
      /\bshooting\b/i,
      /\bshot\b/i,
      /\ballegations?\b/i,
      /\baccused\b/i,
      /\baccuses\b/i,
      /\bfraud\b/i,
      /\bsettlement\b/i,
      /\bbrawl\b/i,
      /\baltercation\b/i,
      /\bfight\b/i,
      /\bjumped\b/i,
      /\bpunched\b/i,
      /\bassault\b/i
    ]
  },
  {
    tag: 'Backlash / Drama',
    weight: 2.2,
    patterns: [
      /\bbacklash\b/i,
      /\bcontrovers(?:y|ial)\b/i,
      /\bunder\s+fire\b/i,
      /\bcriticiz(?:ed|es|ing)\b/i,
      /\boutrage\b/i,
      /\bsparks?\s+(?:fury|outrage|debate|backlash)\b/i,
      /\bapologiz(?:es|ed)\b/i,
      /\bapology\b/i,
      /\bcancel(?:ed|led)\b/i,
      /\bboycott\b/i,
      /\bleak(?:ed|s)?\b/i,
      /\bdrama\b/i,
      /\bbreakup\b/i,
      /\bdivorce\b/i,
      /\bcheat(?:ing|ed|s)?\b/i,
      /\bdenies\b/i,
      /\brefutes\b/i,
      /\bheated\b/i,
      /\bmeltdown\b/i,
      /\brant(?:s|ing)?\b/i,
      /\bflop(?:s|ped)?\b/i,
      /\bbankrupt/i,
      /\bevicted\b/i,
      /\bforeclosure\b/i,
      /\bdebt\b/i,
      /\bbanned\b/i,
      /\bfired\b/i,
      /\bdropped\s+(?:by|from)\b/i,
      /\bscrapped\b/i,
      /\bscandal\b/i
    ]
  }
]

const PROMO_PENALTY_PATTERNS = [
  /\bannounces?\s+(?:new\s+)?(?:tour|album|single|merch|collection)\b/i,
  /\blivestream\b/i,
  /\bshowed\s+love\b/i,
  /\bcelebrates?\b/i,
  /\bhonored\b/i,
  /\bgives\s+back\b/i,
  /\bdonates?\b/i,
  /\bpartners\s+with\b/i
]

const scoreConflict = (title = '', snippet = '') => {
  const titleText = String(title || '')
  const bodyText = String(snippet || '')
  let score = 0
  const matchedTags = []
  const matchedSignals = []

  for (const group of CONFLICT_GROUPS) {
    let groupHit = false
    for (const regex of group.patterns) {
      const titleMatch = titleText.match(regex)
      const bodyMatch = !titleMatch ? bodyText.match(regex) : null
      if (titleMatch) {
        score += group.weight
        groupHit = true
        matchedSignals.push(titleMatch[0].toLowerCase())
      } else if (bodyMatch) {
        score += group.weight * 0.5
        groupHit = true
        matchedSignals.push(bodyMatch[0].toLowerCase())
      }
    }
    if (groupHit) matchedTags.push(group.tag)
  }

  for (const promoRegex of PROMO_PENALTY_PATTERNS) {
    if (promoRegex.test(titleText)) {
      score -= 1.5
    }
  }

  const finalScore = Number(Math.max(0, score).toFixed(2))
  const conflictLevel = finalScore >= 4.5 ? 'high' : finalScore >= 2 ? 'medium' : 'low'

  return {
    conflictScore: finalScore,
    conflictLevel,
    hasConflict: finalScore >= 2,
    conflictTags: matchedTags,
    conflictSignals: [...new Set(matchedSignals)].slice(0, 4)
  }
}

module.exports = { scoreConflict }
