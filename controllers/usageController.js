const { getUsageSummary } = require('../services/usageTrackerService')

const getUsageSummaryHandler = async (req, res) => {
  const days = req.query.days || 30
  const summary = await getUsageSummary({ days })
  return res.json(summary)
}

module.exports = {
  getUsageSummaryHandler
}
