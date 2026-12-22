const { getUsageSummary } = require('../services/usageTrackerService')

const getUsageSummaryHandler = async (req, res) => {
  const days = req.query.days || 'cycle'
  const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1'
  const summary = await getUsageSummary({ days, forceRefresh })
  return res.json(summary)
}

module.exports = {
  getUsageSummaryHandler
}
