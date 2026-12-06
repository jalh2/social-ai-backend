const User = require('../models/userModel')
const { hashPassword, comparePassword } = require('../utils/encryption')

const login = async (req, res) => {
  const { username, password } = req.body
  if (!username || !password) {
    return res.status(400).json({ message: 'Username and password are required' })
  }

  const user = await User.findOne({ username: String(username).trim() })
  if (!user || !user.isActive) {
    return res.status(401).json({ message: 'Invalid credentials' })
  }

  const ok = comparePassword(password, user.password)
  if (!ok) {
    return res.status(401).json({ message: 'Invalid credentials' })
  }

  req.session.user = {
    id: user._id.toString(),
    role: user.role,
    username: user.username,
    email: user.email || ''
  }

  return res.json({
    id: user._id.toString(),
    username: user.username,
    role: user.role,
    email: user.email || ''
  })
}

const logout = (req, res) => {
  if (!req.session) return res.json({ message: 'Logged out' })
  req.session.destroy(() => {
    res.clearCookie('connect.sid')
    res.json({ message: 'Logged out' })
  })
}

const me = (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ message: 'Unauthorized' })
  }
  return res.json(req.session.user)
}

const createUser = async (req, res) => {
  const { username, password, role = 'creator', email = '' } = req.body
  if (!username || !password) {
    return res.status(400).json({ message: 'Username and password are required' })
  }

  const exists = await User.findOne({ username: String(username).trim() })
  if (exists) {
    return res.status(400).json({ message: 'User already exists' })
  }

  const hashed = hashPassword(password)
  const user = await User.create({
    username: String(username).trim(),
    password: hashed,
    role,
    email: String(email).trim()
  })

  return res.status(201).json({
    id: user._id.toString(),
    username: user.username,
    role: user.role,
    email: user.email,
    isActive: user.isActive
  })
}

const listUsers = async (req, res) => {
  const users = await User.find({}, '_id username role email isActive createdAt updatedAt')
    .sort({ createdAt: -1 })
  return res.json(users)
}

const updatePassword = async (req, res) => {
  const { currentPassword, newPassword } = req.body
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ message: 'Current and new password are required' })
  }

  const user = await User.findById(req.session.user.id)
  if (!user) return res.status(404).json({ message: 'User not found' })

  if (!comparePassword(currentPassword, user.password)) {
    return res.status(400).json({ message: 'Current password incorrect' })
  }

  user.password = hashPassword(newPassword)
  await user.save()
  return res.json({ success: true })
}

const setActive = async (req, res) => {
  const { userId, isActive } = req.body
  if (!userId || typeof isActive !== 'boolean') {
    return res.status(400).json({ message: 'Invalid userId or isActive' })
  }

  const user = await User.findByIdAndUpdate(userId, { isActive }, { new: true })
  if (!user) return res.status(404).json({ message: 'User not found' })

  return res.json({
    id: user._id.toString(),
    username: user.username,
    role: user.role,
    isActive: user.isActive
  })
}

module.exports = { login, logout, me, createUser, listUsers, updatePassword, setActive }
