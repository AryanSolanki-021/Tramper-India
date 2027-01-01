import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import {
  Archive, ArrowLeft, ArrowRight, ChevronDown, ChevronLeft, ChevronRight, ChevronUp,
  AlertCircle, Compass, Eye, LayoutDashboard, LogOut, Menu,
  Package, Plus, Search, Settings, Trash2, Upload, Image, Video, Smartphone,
  X, GripVertical, Check
} from 'lucide-react'
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom'
import { createPortal } from 'react-dom'
import { supabase } from '../lib/supabase'
import { signInAdmin, verifyAdminAccess } from './auth'
import {
  createDestination as insertDestination,
  deleteDestination as removeDestination,
  destinationErrorMessage,
  fetchDestinations,
  updateDestination as saveDestination,
} from './data/destinationsService'
import {
  deletePackage,
  fetchPackageWithItinerary,
  fetchPackages,
  packageErrorMessage,
  savePackageWithItinerary,
  setPackageStatus,
  slugifyPackage,
  uploadPackageItineraryPdf,
} from './data/packagesService'
import {
  formatDeparturePrice,
  getDepartureCalendarDate,
  getEffectiveDeparturePrice,
  validateDepartureBatches,
} from '../services/packageDepartures'
import {
  packageImageErrorMessage,
  savePackageImages,
  validatePackageHotelImageFile,
  uploadPackageImage,
  uploadPackageHotelImage,
  validatePackageItineraryImageFile,
  validatePackageImageFile,
} from './data/packageImagesService'
import {
  createGalleryImage,
  fetchAdminGalleryImages,
  fetchPendingGalleryOrphanCleanupJobs,
  fetchGalleryDestinations,
  galleryImageErrorMessage,
  removeGalleryImage,
  removeOrphanedGalleryImage,
  updateGalleryImage,
  uploadGalleryImage,
} from './data/galleryService'
import {
  DEFAULT_HERO_IMAGE_URL,
  fetchPublishedHeroMedia,
  heroMediaErrorMessage,
} from '../services/heroMediaService'
import {
  fetchAdminHeroMedia,
  retireHeroVideo,
  saveHeroMedia,
  uploadHeroVideo,
} from './data/heroMediaService'
import {
  DEFAULT_COMPANY_SETTINGS,
  CompanySettingsValidationError,
  companySettingsErrorMessage,
  fetchCompanySettings,
  saveCompanySettings,
} from '../services/companySettingsService'
import { packages as packageImagePlaceholders } from '../data/packages'
import './admin.css'

const tabs = ['Basic information', 'Departure Schedule', 'Itinerary', 'Images', 'Additional details', 'Preview & publish']
const AuthContext = createContext(null)
const SettingsDirtyContext = createContext(() => {})

function createBlankPackageForm() {
  return {
    name: '', slug: '', destination_id: '', destination_ids: [], category: '', route: '', starting_locations: '',
    short_description: '', detailed_description: '',
    price: '', price_basis: 'Per person', duration_days: '', duration_nights: '',
    itinerary: [{ day: 1, title: '', description: '', image_url: '', highlights: '', stay: '', meals: '' }], cover_image_url: '', gallery_image_urls: [],
    inclusions: [''], exclusions: [''], notes: [''], pricing_terms: '', hotel_options: '', hotels: [], train_timings: [],
    sort_order: 0, featured_order: 0, is_trending: false, itinerary_pdf_url: '',
    is_featured: false, status: 'draft', departure_type: 'flexible', batches: [],
  }
}

function getPackageDestinationList(item) {
  if (Array.isArray(item?.destinations) && item.destinations.length) {
    return item.destinations.filter((dest) => dest?.id || dest?.name)
  }
  if (item?.destination?.name || item?.destination_id) {
    return [{ id: item.destination_id, ...item.destination }]
  }
  return []
}

function formatPackageDestinationNames(item) {
  const names = [...new Set(getPackageDestinationList(item).map((dest) => dest?.name).filter(Boolean))]
  return names.length ? names.join(', ') : 'Unknown destination'
}

function isEmptyPrice(value) {
  return value === null || value === undefined || (typeof value === 'string' && !value.trim())
}

function formatAdminPackagePrice(value) {
  if (isEmptyPrice(value)) return 'Call for price'
  const amount = Number(value)
  return Number.isFinite(amount) ? `₹${amount.toLocaleString('en-IN')}` : 'Call for price'
}

function renderAdminDescriptionPreview(value) {
  const lines = String(value || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^(?:[-•*–—]+\s*)+/, '').trim())
    .filter(Boolean)
  if (!lines.length) return <p>Add a short description.</p>
  if (lines.length === 1) return <p>{lines[0]}</p>
  return (
    <ul className="preview-description-bullets">
      {lines.map((line, index) => <li key={index}>{line}</li>)}
    </ul>
  )
}

function AuthLoading() {
  return <main className="admin-auth-loading" role="status">Verifying administrator access…</main>
}

function AdminAuthProvider({ children }) {
  const [status, setStatus] = useState('checking')
  const [user, setUser] = useState(null)
  const [authError, setAuthError] = useState('')
  const requestId = useRef(0)
  const mounted = useRef(false)
  const authorizedUserId = useRef(null)
  const signInInProgress = useRef(false)
  const unauthorizedSignOut = useRef(false)

  const applyAuthorization = useCallback(async (result, currentRequest) => {
    if (!mounted.current || currentRequest !== requestId.current) return { status: 'stale' }

    if (result.status === 'authorized') {
      authorizedUserId.current = result.user.id
      setUser(result.user)
      setStatus('authorized')
      setAuthError('')
      return result
    }

    authorizedUserId.current = null
    setUser(null)
    if (result.status === 'unauthorized') {
      setStatus('unauthenticated')
      setAuthError(result.message)
      unauthorizedSignOut.current = true
      try {
        const { error } = await supabase.auth.signOut()
        if (error) {
          console.error('Unable to clear the unauthorized Supabase session.', error)
          setAuthError(`${result.message} The session could not be cleared automatically.`)
        }
      } catch (error) {
        console.error('Unable to clear the unauthorized Supabase session.', error)
        setAuthError(`${result.message} The session could not be cleared automatically.`)
      } finally {
        unauthorizedSignOut.current = false
      }
      return result
    }

    if (result.status === 'error') {
      setStatus('error')
      setAuthError(result.message)
      return result
    }

    setStatus('unauthenticated')
    return result
  }, [])

  const verifyAuthorization = useCallback(async () => {
    const currentRequest = ++requestId.current
    setStatus('checking')
    const result = await verifyAdminAccess()
    return applyAuthorization(result, currentRequest)
  }, [applyAuthorization])

  const signIn = useCallback(async (email, password) => {
    const currentRequest = ++requestId.current
    setAuthError('')
    setStatus('checking')
    signInInProgress.current = true
    let result
    try {
      result = await signInAdmin(email, password)
    } catch (error) {
      console.error('Unable to complete admin sign-in.', error)
      result = { status: 'error', message: 'Unable to sign in right now. Please try again.' }
    } finally {
      signInInProgress.current = false
    }
    return applyAuthorization(result, currentRequest)
  }, [applyAuthorization])

  const signOut = useCallback(async () => {
    setAuthError('')
    try {
      const { error } = await supabase.auth.signOut()
      if (error) {
        console.error('Unable to sign out of Supabase Auth.', error)
        return { error: 'Unable to sign out. Please try again.' }
      }
      requestId.current += 1
      authorizedUserId.current = null
      setUser(null)
      setStatus('unauthenticated')
      return { status: 'signed_out' }
    } catch (error) {
      console.error('Unable to sign out of Supabase Auth.', error)
      return { error: 'Unable to sign out. Please try again.' }
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    let refreshTimer
    const initialTimer = window.setTimeout(() => {
      void verifyAuthorization()
    }, 0)
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' || !session) {
        requestId.current += 1
        authorizedUserId.current = null
        setUser(null)
        setStatus('unauthenticated')
        if (!unauthorizedSignOut.current) setAuthError('')
        return
      }

      if (event === 'INITIAL_SESSION' || (event === 'SIGNED_IN' && signInInProgress.current)) return
      if (session.user.id === authorizedUserId.current) return

      window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(() => {
        void verifyAuthorization()
      }, 0)
    })

    return () => {
      mounted.current = false
      requestId.current += 1
      window.clearTimeout(initialTimer)
      window.clearTimeout(refreshTimer)
      subscription.unsubscribe()
    }
  }, [verifyAuthorization])

  return (
    <AuthContext.Provider value={{ status, user, authError, signIn, signOut }}>
      {children}
    </AuthContext.Provider>
  )
}

function useAdminAuth() {
  return useContext(AuthContext)
}

function useAdminPackages() {
  const [packages, setPackages] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const refreshPackages = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setPackages(await fetchPackages())
      return true
    } catch (loadError) {
      setError(packageErrorMessage(loadError))
      return false
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refreshPackages()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [refreshPackages])

  return { packages, setPackages, loading, error, refreshPackages }
}

function packageImage(item) {
  return item.cover_image_url
    || item.gallery_image_urls?.[0]
    || item.destination?.cover_image_url
    || packageImagePlaceholders.find((placeholder) => placeholder.slug === item.slug)?.image
    || '/assets/tramper-logo.png'
}

function AdminLogin() {
  const navigate = useNavigate()
  const { status, authError, signIn } = useAdminAuth()
  const [show, setShow] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function submit(event) {
    event.preventDefault()
    setError('')
    setLoading(true)
    try {
      const result = await signIn(email.trim(), password)
      if (result.status === 'authorized') {
        navigate('/admin/dashboard')
      } else if (result.status !== 'stale') {
        setError(result.message || authError || 'Unable to sign in. Please try again.')
      }
    } catch (submitError) {
      console.error('Admin sign-in failed unexpectedly.', submitError)
      setError('Unable to sign in right now. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  if (status === 'checking') return <AuthLoading />
  if (status === 'authorized') return <Navigate to="/admin/dashboard" replace />

  return (
    <main className="admin-login">
      <section className="login-card">
        <img src="/assets/tramper-logo.png" alt="TRAMPER India" />
        <div className="login-heading"><span>TRAMPER CMS</span><h1>Welcome back</h1><p>Manage journeys, destinations and media.</p></div>
        <form onSubmit={submit}>
          {(error || authError) && <div className="form-error"><AlertCircle size={16} />{error || authError}</div>}
          <label>Email address<input type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="Enter your email address" /></label>
          <label>Password<div className="password-field"><input type={show ? 'text' : 'password'} autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Enter your password" /><button type="button" onClick={() => setShow((value) => !value)}>{show ? 'Hide' : 'Show'}</button></div></label>
          <button className="admin-primary login-submit" type="submit" disabled={loading}>{loading ? 'Signing in…' : 'Sign in'}<ArrowRight size={16} /></button>
        </form>
        <p className="admin-auth-note">Access is limited to authorized administrators.</p>
      </section>
    </main>
  )
}

function RequireAdmin({ children }) {
  const { status } = useAdminAuth()
  if (status === 'checking') return <AuthLoading />
  return status === 'authorized' ? children : <Navigate to="/admin/login" replace />
}

function AdminLayout({ children }) {
  const [open, setOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [logoutError, setLogoutError] = useState('')
  const [loggingOut, setLoggingOut] = useState(false)
  const profileRef = useRef(null)
  const profileTriggerRef = useRef(null)
  const profileMenuRef = useRef(null)
  const settingsDirtyRef = useRef(false)
  const [profilePosition, setProfilePosition] = useState(null)
  const navigate = useNavigate()
  const location = useLocation()
  const { user, signOut } = useAdminAuth()
  const setSettingsDirty = useCallback((dirty) => {
    settingsDirtyRef.current = dirty
  }, [])
  const adminName = [
    user?.user_metadata?.full_name,
    user?.user_metadata?.name,
    user?.user_metadata?.display_name,
  ].find((name) => typeof name === 'string' && name.trim())?.trim() || 'Tramper Admin'
  const adminInitials = adminName.split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()
  const nav = [
    ['dashboard', LayoutDashboard, 'Dashboard'],
    ['packages', Package, 'Packages'],
    ['destinations', Compass, 'Destinations'],
    ['media', Image, 'Media library'],
    ['settings', Settings, 'Settings'],
  ]
  function updateProfilePosition() {
    const trigger = profileTriggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const width = Math.min(290, window.innerWidth - 24)
    const right = Math.max(12, window.innerWidth - rect.right)
    const top = rect.bottom + 8
    setProfilePosition({
      top,
      right,
      width,
      maxHeight: Math.max(100, window.innerHeight - top - 12),
    })
  }

  function confirmSettingsNavigation(event) {
    if (!settingsDirtyRef.current) return true
    const target = new URL(event.currentTarget.href, window.location.origin)
    if (target.pathname === location.pathname) return true
    if (!window.confirm('You have unsaved company settings. Leave this page and discard your changes?')) {
      event.preventDefault()
      return false
    }
    settingsDirtyRef.current = false
    return true
  }

  async function logout() {
    if (loggingOut) return
    if (settingsDirtyRef.current && !window.confirm('You have unsaved company settings. Sign out and discard your changes?')) return
    settingsDirtyRef.current = false
    setLogoutError('')
    setLoggingOut(true)
    try {
      const result = await signOut()
      if (result.error) {
        setLogoutError(result.error)
        setProfileOpen(true)
        return
      }
      setProfileOpen(false)
      navigate('/admin/login')
    } finally {
      setLoggingOut(false)
    }
  }

  useEffect(() => {
    if (!profileOpen) return undefined
    function handleOutsideClick(event) {
      if (profileRef.current?.contains(event.target) || profileMenuRef.current?.contains(event.target)) return
      setProfileOpen(false)
    }
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        setProfileOpen(false)
        profileTriggerRef.current?.focus()
        return
      }
      const menuItems = profileMenuRef.current?.querySelectorAll('[role="menuitem"]')
      if (!menuItems?.length) return
      if (event.key === 'Tab' && !event.shiftKey && event.target === profileTriggerRef.current) {
        event.preventDefault()
        menuItems[0].focus()
        return
      }
      const currentIndex = [...menuItems].indexOf(document.activeElement)
      let nextIndex = null
      if (event.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % menuItems.length
      if (event.key === 'ArrowUp') nextIndex = currentIndex < 0 ? menuItems.length - 1 : (currentIndex - 1 + menuItems.length) % menuItems.length
      if (event.key === 'Home') nextIndex = 0
      if (event.key === 'End') nextIndex = menuItems.length - 1
      if (nextIndex !== null) {
        event.preventDefault()
        menuItems[nextIndex].focus()
      }
    }
    function handleFocusIn(event) {
      if (profileRef.current?.contains(event.target) || profileMenuRef.current?.contains(event.target)) return
      setProfileOpen(false)
    }
    document.addEventListener('pointerdown', handleOutsideClick)
    document.addEventListener('keydown', handleKeyDown)
    document.addEventListener('focusin', handleFocusIn)
    window.addEventListener('resize', updateProfilePosition)
    window.addEventListener('scroll', updateProfilePosition, true)
    return () => {
      document.removeEventListener('pointerdown', handleOutsideClick)
      document.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('focusin', handleFocusIn)
      window.removeEventListener('resize', updateProfilePosition)
      window.removeEventListener('scroll', updateProfilePosition, true)
    }
  }, [profileOpen])

  return (
    <div className="admin-shell">
      <aside className={open ? 'admin-sidebar is-open' : 'admin-sidebar'}>
        <div className="admin-brand"><img src="/assets/tramper-logo.png" alt="TRAMPER India" /><button type="button" onClick={() => setOpen(false)} aria-label="Close navigation"><X size={20} /></button></div>
        <nav aria-label="Admin navigation">
          {nav.map(([slug, Icon, label]) => <NavLink key={slug} to={`/admin/${slug}`} onClick={(event) => { if (confirmSettingsNavigation(event)) setOpen(false) }}><Icon size={18} /><span>{label}</span></NavLink>)}
        </nav>
        <div className="sidebar-footer">{logoutError && <div className="form-error"><AlertCircle size={16} />{logoutError}</div>}<button type="button" onClick={logout}><LogOut size={17} />Sign out</button></div>
      </aside>
      {open && <button className="sidebar-backdrop" type="button" aria-label="Close navigation" onClick={() => setOpen(false)} />}
      <SettingsDirtyContext.Provider value={setSettingsDirty}>
        <div className="admin-main">
        <header className="admin-header">
          <button className="mobile-menu" type="button" onClick={() => setOpen(true)} aria-label="Open navigation"><Menu size={20} /></button>
          <div className="admin-profile" ref={profileRef}>
            <button
              ref={profileTriggerRef}
              className="admin-profile-trigger"
              type="button"
              aria-expanded={profileOpen}
              aria-haspopup="menu"
              aria-controls="admin-profile-menu"
              onClick={(event) => {
                setLogoutError('')
                const opening = !profileOpen
                if (opening) updateProfilePosition()
                setProfileOpen((value) => !value)
                if (opening && event.detail === 0) {
                  window.requestAnimationFrame(() => profileMenuRef.current?.querySelector('[role="menuitem"]')?.focus())
                }
              }}
            >
              <span className="avatar">{adminInitials || 'TA'}</span>
              <span className="admin-profile-identity"><strong>{adminName}</strong><small>Administrator</small></span>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
          </div>
          {profileOpen && profilePosition && createPortal(<div
            ref={profileMenuRef}
            className="admin-profile-menu"
            style={profilePosition}
          >
              <div className="admin-profile-account">
                <strong>{adminName}</strong>
                <span>{user?.email || 'No email address is associated with this account.'}</span>
              </div>
              {logoutError && <div className="form-error" role="alert"><AlertCircle size={16} />{logoutError}</div>}
              <nav id="admin-profile-menu" role="menu" aria-label="Administrator menu">
                <Link role="menuitem" to="/admin/settings" onClick={(event) => { if (confirmSettingsNavigation(event)) setProfileOpen(false) }}><Settings size={16} />Settings</Link>
                <button role="menuitem" type="button" onClick={() => void logout()} disabled={loggingOut}><LogOut size={16} />{loggingOut ? 'Signing out…' : 'Sign out'}</button>
              </nav>
            </div>, document.body)}
        </header>
        <main className="admin-content">{children}</main>
        </div>
      </SettingsDirtyContext.Provider>
    </div>
  )
}

function PageHeader({ title, subtitle, action }) {
  return <div className="page-header"><div><span className="page-kicker">TRAMPER CMS</span><h1>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>{action}</div>
}

function Dashboard() {
  const { packages, loading: packagesLoading, error: packagesError } = useAdminPackages()
  const [destinations, setDestinations] = useState([])
  const [destinationsLoading, setDestinationsLoading] = useState(true)
  const [destinationsError, setDestinationsError] = useState('')

  useEffect(() => {
    let active = true
    fetchDestinations()
      .then((items) => {
        if (active) setDestinations(items)
      })
      .catch((error) => {
        if (active) setDestinationsError(destinationErrorMessage(error))
      })
      .finally(() => {
        if (active) setDestinationsLoading(false)
      })
    return () => { active = false }
  }, [])

  const packageStatsUnavailable = packagesLoading || Boolean(packagesError)
  const recentPackages = [...packages].sort((left, right) => {
    const updatedAt = (value) => {
      const timestamp = Date.parse(value || '')
      return Number.isFinite(timestamp) ? timestamp : 0
    }
    return updatedAt(right.updated_at) - updatedAt(left.updated_at)
  }).slice(0, 5)
  const stats = [
    ['Total packages', packageStatsUnavailable ? '—' : packages.length, Package, 'View packages', '/admin/packages'],
    ['Published packages', packageStatsUnavailable ? '—' : packages.filter((item) => item.status === 'published').length, Eye, 'Manage', '/admin/packages'],
    ['Draft packages', packageStatsUnavailable ? '—' : packages.filter((item) => item.status === 'draft').length, Archive, 'Review drafts', '/admin/packages'],
    ['Destinations', destinationsLoading || destinationsError ? '—' : destinations.length, Compass, 'Manage destinations', '/admin/destinations'],
    ['Featured packages', packageStatsUnavailable ? '—' : packages.filter((item) => item.is_featured && item.status === 'published' && item.destination?.is_published === true).length, Image, 'View featured', '/admin/packages'],
  ]
  return (
    <><PageHeader title="Dashboard" subtitle="Overview of TRAMPER's customer-facing content." action={<Link className="admin-primary" to="/admin/packages/new"><Plus size={16} />Add package</Link>} />
      {destinationsError && <div className="form-error" role="alert"><AlertCircle size={16} />{destinationsError}</div>}
      <div className="stats-grid">{stats.map(([label, value, Icon, linkText, href]) => <article className="stat-card" key={label}><div><span>{label}</span><strong>{value}</strong></div><span className="stat-icon"><Icon size={20} /></span><Link to={href}>{linkText}<ArrowRight size={14} /></Link></article>)}</div>
      <section className="admin-panel"><div className="panel-heading"><div><span>CONTENT</span><h2>Recently updated packages</h2></div><Link to="/admin/packages">View all<ArrowRight size={14} /></Link></div>
        {packagesLoading ? <div className="empty-state" role="status"><p>Loading packages…</p></div>
          : packagesError ? <div className="form-error" role="alert"><AlertCircle size={16} />{packagesError}</div>
            : packages.length ? <div className="recent-table">{recentPackages.map((item) => <article key={item.id}><img src={packageImage(item)} alt="" /><div><strong>{item.name}</strong><span>{formatPackageDestinationNames(item)} · {item.duration_days || '—'} days</span></div><span className={`status ${item.status}`}>{item.status}</span><Link to={`/admin/packages/${item.id}/edit`}>Edit</Link></article>)}</div>
              : <div className="empty-state"><Package size={30} /><h3>No packages yet</h3><p>Packages saved to Supabase will appear here.</p></div>}
      </section>
    </>
  )
}

function PackagesPage() {
  const [query, setQuery] = useState('')
  const [destination, setDestination] = useState('')
  const [status, setStatus] = useState('')
  const [category, setCategory] = useState('')
  const [sort, setSort] = useState('sort_order')
  const [archivingId, setArchivingId] = useState(null)
  const [deletingId, setDeletingId] = useState(null)
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const { packages, setPackages, loading, error, refreshPackages } = useAdminPackages()
  const location = useLocation()
  let items = packages.filter((item) => [
    item.name,
    formatPackageDestinationNames(item),
    item.category,
  ].filter(Boolean).join(' ').toLowerCase().includes(query.toLowerCase()))
  if (destination) {
    items = items.filter((item) => (
      item.destination_ids?.includes(destination)
      || item.destination_id === destination
    ))
  }
  if (status) items = items.filter((item) => item.status === status)
  if (category) items = items.filter((item) => item.category === category)
  items.sort((a, b) => sort === 'sort_order'
    ? (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name)
    : sort === 'name'
      ? a.name.localeCompare(b.name)
      : String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
  const categories = [...new Set(items.map((item) => item.category).filter(Boolean))]
  const destinationMap = new Map()
  for (const item of packages) {
    for (const dest of getPackageDestinationList(item)) {
      if (dest?.id && !destinationMap.has(dest.id)) {
        destinationMap.set(dest.id, dest.name || 'Unknown destination')
      }
    }
  }
  const destinations = [...destinationMap.entries()].sort((a, b) => a[1].localeCompare(b[1]))

  async function archive(item) {
    if (!window.confirm(`Archive "${item.name}"? It will remain available for future restoration.`)) return
    setArchivingId(item.id)
    setActionError('')
    setActionNotice('')
    try {
      await setPackageStatus(item.id, 'archived', item.updated_at)
      setActionNotice(`"${item.name}" was archived.`)
      await refreshPackages()
    } catch (archiveError) {
      setActionError(packageErrorMessage(archiveError))
    } finally {
      setArchivingId(null)
    }
  }

  async function remove(item) {
    const confirmed = window.confirm(
      `Delete "${item.name}"? All its departure batches, departures, itinerary days, and images will also be removed. Existing customer enquiries will be kept.`,
    )
    if (!confirmed) return
    setDeletingId(item.id)
    setActionError('')
    setActionNotice('')
    try {
      await deletePackage(item.id)
      setPackages((current) => current.filter((pkg) => pkg.id !== item.id))
      setActionNotice(`"${item.name}" was deleted.`)
    } catch (deleteError) {
      setActionError(packageErrorMessage(deleteError))
    } finally {
      setDeletingId(null)
    }
  }

  return (
    <><PageHeader title="Packages" subtitle="Create, publish and organise travel packages." action={<Link className="admin-primary" to="/admin/packages/new"><Plus size={16} />Add package</Link>} />
      {location.state?.notice && <div className="saved-indicator package-notice"><Check size={15} />{location.state.notice}</div>}
      {actionNotice && <div className="saved-indicator package-notice"><Check size={15} />{actionNotice}</div>}
      {(error || actionError) && <div className="form-error" role="alert"><AlertCircle size={16} />{error || actionError}<button type="button" className="admin-secondary" onClick={() => void refreshPackages()}>Try again</button></div>}
      <section className="admin-panel">
        <div className="table-toolbar"><div className="table-search"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search packages…" /></div><select value={destination} onChange={(event) => setDestination(event.target.value)}><option value="">All destinations</option>{destinations.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="">All statuses</option><option value="published">Published</option><option value="draft">Draft</option><option value="archived">Archived</option></select><select value={category} onChange={(event) => setCategory(event.target.value)}><option value="">All categories</option>{categories.map((item) => <option key={item}>{item}</option>)}</select><select value={sort} onChange={(event) => setSort(event.target.value)}><option value="sort_order">Sort: Order</option><option value="name">Sort: Name</option><option value="updated">Sort: Updated</option></select></div>
        {loading ? <div className="empty-state" role="status"><Package size={30} /><h3>Loading packages</h3><p>Fetching package records from Supabase…</p></div>
          : error ? <div className="empty-state"><Package size={30} /><h3>Packages could not be loaded</h3><p>Use Try again above after resolving the reported error.</p></div>
            : items.length ? <div className="package-table"><div className="package-table-head"><span>Package</span><span>Destination</span><span>Price</span><span>Duration</span><span>State</span><span>Actions</span></div>{items.map((item) => <article key={item.id}><div className="package-name"><img src={packageImage(item)} alt="" /><div><strong>{item.name}</strong><small>{item.category || '—'}</small></div></div><span className="package-destinations-cell">{formatPackageDestinationNames(item)}</span><strong>{formatAdminPackagePrice(item.price)}</strong><span>{item.duration_days || '—'} days</span><div className="package-state"><span className={`status ${item.status}`}>{item.status}</span>{item.is_featured && <small>Featured (#{item.featured_order ?? 0})</small>}{item.is_trending && <small className="package-trending-badge">Trending</small>}<small className="package-order-meta">Order #{item.sort_order ?? 0}</small></div><div className="row-actions"><Link to={`/packages/${item.slug}`} title="Preview" onClick={(event) => { event.preventDefault(); window.open(`/packages/${item.slug}`, '_blank') }}><Eye size={16} /></Link><Link to={`/admin/packages/${item.id}/edit`} title="Edit"><Settings size={16} /></Link><button type="button" className="row-delete-button" onClick={() => remove(item)} title={deletingId === item.id ? 'Deleting...' : 'Delete'} aria-label={deletingId === item.id ? `Deleting ${item.name}` : `Delete ${item.name}`} disabled={deletingId === item.id || archivingId === item.id}>{deletingId === item.id ? <span className="row-delete-loading">Deleting...</span> : <Trash2 size={15} />}</button>{item.status !== 'archived' && <button type="button" onClick={() => archive(item)} title="Archive" disabled={archivingId === item.id || deletingId === item.id}><Archive size={16} /></button>}</div></article>)}</div>
              : <div className="empty-state"><Package size={30} /><h3>{packages.length ? 'No packages found' : 'No packages yet'}</h3><p>{packages.length ? 'Try changing filters or add a package.' : 'Packages saved to Supabase will appear here.'}</p></div>}
      </section>
    </>
  )
}

function Field({ label, error, children, className = '' }) {
  return <label className={`admin-field ${className}`}><span>{label}</span>{children}{error && <small className="field-error">{error}</small>}</label>
}

function PackageForm() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [destinations, setDestinations] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [activeTab, setActiveTab] = useState(0)
  const [errors, setErrors] = useState({})
  const [saveError, setSaveError] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadingKind, setUploadingKind] = useState('')
  const [dayPhotoUploading, setDayPhotoUploading] = useState(null)
  const [dayPhotoErrors, setDayPhotoErrors] = useState({})
  const [hotelPhotoUploading, setHotelPhotoUploading] = useState(null)
  const [hotelPhotoErrors, setHotelPhotoErrors] = useState({})
  const [imageUploadNotice, setImageUploadNotice] = useState('')
  const [pdfUploading, setPdfUploading] = useState(false)
  const [pdfUploadError, setPdfUploadError] = useState('')
  const [pdfUploadNotice, setPdfUploadNotice] = useState('')
  const [savedPackageId, setSavedPackageId] = useState(id || null)
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState(null)
  const [form, setForm] = useState(createBlankPackageForm)
  const [coverImage, setCoverImage] = useState(null)
  const [galleryImages, setGalleryImages] = useState([])
  const [galleryUrlText, setGalleryUrlText] = useState('')
  const [draftReadyKey, setDraftReadyKey] = useState(null)
  const draftStorageKey = `admin-package-draft:${id || 'new'}`
  const imageRefsByUrl = useRef(new Map())
  const dayPhotoUploadUrls = useRef(new Set())
  const hotelPhotoUploadUrls = useRef(new Set())
  const uploadingRef = useRef(false)

  useEffect(() => {
    let active = true
    const timer = window.setTimeout(async () => {
      setLoading(true)
      setDraftReadyKey(null)
      setLoadError('')
      setSavedPackageId(id || null)
      setExpectedUpdatedAt(null)
      setCoverImage(null)
      setGalleryImages([])
      dayPhotoUploadUrls.current = new Set()
      hotelPhotoUploadUrls.current = new Set()
      setDayPhotoUploading(null)
      setDayPhotoErrors({})
      setHotelPhotoUploading(null)
      setHotelPhotoErrors({})
      setImageUploadNotice('')
      imageRefsByUrl.current = new Map()
      try {
        const [destinationRows, packageData] = await Promise.all([
          fetchDestinations(),
          id ? fetchPackageWithItinerary(id) : Promise.resolve(null),
        ])
        if (!active) return
        setDestinations(destinationRows)
        let initialForm = createBlankPackageForm()
        let initialCover = null
        let initialGallery = []
        let initialGalleryText = ''
        if (packageData) {
          const row = packageData.package
          setExpectedUpdatedAt(row.updated_at || null)
          initialCover = packageData.coverImage
          initialGallery = packageData.galleryImages
          initialGalleryText = initialGallery.map((image) => image.secure_url).join('\n')
          const loadedDestinationIds = Array.isArray(row.destination_ids) && row.destination_ids.length
            ? row.destination_ids
            : row.destination_id
              ? [row.destination_id]
              : []
          initialForm = {
            name: row.name || '',
            slug: row.slug || '',
            destination_id: loadedDestinationIds[0] || row.destination_id || '',
            destination_ids: loadedDestinationIds,
            category: row.category || '',
            route: row.route || '',
            starting_locations: row.starting_locations || '',
            short_description: row.short_description || '',
            detailed_description: row.description || '',
            price: row.price ?? '',
            price_basis: row.price_basis || 'Per person',
            duration_days: row.duration_days ?? '',
            duration_nights: row.duration_nights ?? '',
            itinerary: packageData.itinerary.map((day) => ({
              id: day.id,
              day: day.day_number,
              title: day.title || '',
              description: day.description || '',
              overnight_location: day.overnight_location || '',
              image_url: day.image_url || '',
              highlights: day.highlights || '',
              stay: day.stay || day.overnight_location || '',
              meals: day.meals || '',
            })),
            cover_image_url: initialCover?.secure_url || '',
            gallery_image_urls: initialGallery.map((image) => image.secure_url),
            inclusions: row.inclusions?.length ? row.inclusions : [''],
            exclusions: row.exclusions?.length ? row.exclusions : [''],
            notes: row.notes?.length ? row.notes : [''],
            pricing_terms: row.pricing_terms || '',
            hotel_options: row.hotel_options || '',
            hotels: packageData.hotels.map((hotel) => ({
              id: hotel.id,
              sort_order: hotel.sort_order,
              image_url: hotel.image_url || '',
              nights: hotel.nights || '',
              city: hotel.city || '',
              name: hotel.name || '',
              is_or_similar: hotel.is_or_similar === true,
              day_label: hotel.day_label || '',
              meals: hotel.meals || '',
              category: hotel.category || '',
              map_url: hotel.map_url || '',
            })),
            train_timings: Array.isArray(row.train_timings) ? row.train_timings.map((timing) => ({
              train_no: typeof timing.train_no === 'string' ? timing.train_no : '',
              train_name: typeof timing.train_name === 'string' ? timing.train_name : '',
              from: typeof timing.from === 'string' ? timing.from : '',
              to: typeof timing.to === 'string' ? timing.to : '',
              departure: typeof timing.departure === 'string' ? timing.departure : '',
              arrival: typeof timing.arrival === 'string' ? timing.arrival : '',
              day: typeof timing.day === 'string' ? timing.day : '',
            })) : [],
            sort_order: row.sort_order ?? 0,
            featured_order: row.featured_order ?? 0,
            is_trending: row.is_trending === true,
            itinerary_pdf_url: row.itinerary_pdf_url || '',
            is_featured: row.is_featured === true,
            status: row.status || 'draft',
            departure_type: row.departure_type || 'flexible',
            batches: packageData.batches || [],
          }
        }
        let restoredDraft = null
        try {
          const stored = localStorage.getItem(draftStorageKey)
          const parsed = stored ? JSON.parse(stored) : null
          if (parsed?.dirty === true && parsed.form && typeof parsed.form === 'object' && !Array.isArray(parsed.form)) restoredDraft = parsed
        } catch (draftError) {
          console.error('Unable to read the saved package draft.', draftError)
        }
        const nextForm = restoredDraft
          ? {
              ...initialForm,
              ...restoredDraft.form,
              destination_ids: Array.isArray(restoredDraft.form.destination_ids) && restoredDraft.form.destination_ids.length
                ? restoredDraft.form.destination_ids
                : restoredDraft.form.destination_id
                  ? [restoredDraft.form.destination_id]
                  : initialForm.destination_ids,
            }
          : initialForm
        const nextCover = restoredDraft?.coverImage ?? initialCover
        const nextGallery = Array.isArray(restoredDraft?.galleryImages)
          ? restoredDraft.galleryImages
          : initialGallery
        const nextGalleryText = typeof restoredDraft?.galleryUrlText === 'string'
          ? restoredDraft.galleryUrlText
          : initialGalleryText
        setForm(nextForm)
        if (restoredDraft?.savedPackageId) setSavedPackageId(restoredDraft.savedPackageId)
        if (restoredDraft?.expectedUpdatedAt) setExpectedUpdatedAt(restoredDraft.expectedUpdatedAt)
        setCoverImage(nextCover)
        setGalleryImages(nextGallery)
        setGalleryUrlText(nextGalleryText)
        setActiveTab(Number.isInteger(restoredDraft?.activeTab) ? Math.min(Math.max(restoredDraft.activeTab, 0), tabs.length - 1) : 0)
        imageRefsByUrl.current = new Map(
          [...(nextCover ? [nextCover] : []), ...nextGallery]
            .filter((image) => image.cloudinary_public_id)
            .map((image) => [image.secure_url, image]),
        )
        setDirty(Boolean(restoredDraft))
        setErrors({})
        setDraftReadyKey(draftStorageKey)
      } catch (loadException) {
        if (active) setLoadError(packageErrorMessage(loadException))
      } finally {
        if (active) setLoading(false)
      }
    }, 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [draftStorageKey, id, loadAttempt])

  useEffect(() => {
    if (draftReadyKey !== draftStorageKey || !dirty) return
    try {
      localStorage.setItem(draftStorageKey, JSON.stringify({
        dirty: true,
        form,
        savedPackageId,
        expectedUpdatedAt,
        coverImage,
        galleryImages,
        galleryUrlText,
        activeTab,
      }))
    } catch (draftError) {
      console.error('Unable to save the package draft.', draftError)
    }
  }, [activeTab, coverImage, dirty, draftReadyKey, draftStorageKey, expectedUpdatedAt, form, galleryImages, galleryUrlText, savedPackageId])

  function clearDraft() {
    try {
      localStorage.removeItem(draftStorageKey)
    } catch (draftError) {
      console.error('Unable to clear the saved package draft.', draftError)
    }
  }

  function setValue(field, value) {
    setForm((current) => ({ ...current, [field]: value }))
    setDirty(true)
  }
  function updateDayStay(index, value) {
    setForm((current) => ({
      ...current,
      itinerary: current.itinerary.map((day, dayIndex) => dayIndex === index
        ? { ...day, stay: value, overnight_location: value }
        : day),
    }))
    setDirty(true)
  }
  function toggleDestination(destinationId) {
    setForm((current) => {
      const existing = Array.isArray(current.destination_ids) && current.destination_ids.length
        ? current.destination_ids
        : current.destination_id
          ? [current.destination_id]
          : []
      const nextIds = existing.includes(destinationId)
        ? existing.filter((value) => value !== destinationId)
        : [...existing, destinationId]
      return {
        ...current,
        destination_ids: nextIds,
        destination_id: nextIds[0] || '',
      }
    })
    setDirty(true)
  }
  function removeDestination(destinationId) {
    setForm((current) => {
      const existing = Array.isArray(current.destination_ids) ? current.destination_ids : []
      const nextIds = existing.filter((value) => value !== destinationId)
      return {
        ...current,
        destination_ids: nextIds,
        destination_id: nextIds[0] || '',
      }
    })
    setDirty(true)
  }
  function setList(field, index, value) {
    setForm((current) => ({ ...current, [field]: current[field].map((item, itemIndex) => itemIndex === index ? value : item) }))
    setDirty(true)
  }
  function addList(field) {
    setForm((current) => ({ ...current, [field]: [...current[field], ''] }))
    setDirty(true)
  }
  function removeList(field, index) {
    setForm((current) => ({ ...current, [field]: current[field].filter((_, itemIndex) => itemIndex !== index) }))
    setDirty(true)
  }
  function updateName(value) {
    setForm((current) => ({
      ...current,
      name: value,
      slug: id || savedPackageId ? current.slug : slugifyPackage(value),
    }))
    setDirty(true)
  }
  function updateDay(index, field, value) {
    setForm((current) => ({
      ...current,
      itinerary: current.itinerary.map((day, dayIndex) => dayIndex === index ? { ...day, [field]: value } : day),
    }))
    setDirty(true)
  }
  function updateHotel(index, field, value) {
    setForm((current) => ({
      ...current,
      hotels: current.hotels.map((hotel, hotelIndex) => (
        hotelIndex === index ? { ...hotel, [field]: value } : hotel
      )),
    }))
    setDirty(true)
  }
  async function chooseHotelPhoto(index, event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      validatePackageHotelImageFile(file)
    } catch (uploadError) {
      setHotelPhotoErrors((current) => ({ ...current, [index]: packageImageErrorMessage(uploadError) }))
      return
    }

    setHotelPhotoErrors((current) => ({ ...current, [index]: '' }))
    setHotelPhotoUploading(index)
    try {
      const uploaded = await uploadPackageHotelImage(file)
      hotelPhotoUploadUrls.current.add(uploaded.secure_url)
      updateHotel(index, 'image_url', uploaded.secure_url)
    } catch (uploadError) {
      setHotelPhotoErrors((current) => ({ ...current, [index]: packageImageErrorMessage(uploadError) }))
    } finally {
      setHotelPhotoUploading(null)
    }
  }
  function addHotel() {
    setForm((current) => ({
      ...current,
      hotels: [...current.hotels, {
        image_url: '',
        nights: '',
        city: '',
        name: '',
        is_or_similar: false,
        day_label: '',
        meals: '',
        category: '',
        map_url: '',
      }],
    }))
    setDirty(true)
  }
  function moveHotel(index, offset) {
    setForm((current) => {
      const hotels = [...current.hotels]
      const target = index + offset
      if (target < 0 || target >= hotels.length) return current
      ;[hotels[index], hotels[target]] = [hotels[target], hotels[index]]
      return { ...current, hotels: hotels.map((hotel, hotelIndex) => ({ ...hotel, sort_order: hotelIndex })) }
    })
    setHotelPhotoErrors({})
    setDirty(true)
  }
  function removeHotel(index) {
    setForm((current) => ({
      ...current,
      hotels: current.hotels
        .filter((_, hotelIndex) => hotelIndex !== index)
        .map((hotel, hotelIndex) => ({ ...hotel, sort_order: hotelIndex })),
    }))
    setHotelPhotoErrors({})
    setDirty(true)
  }
  function updateTrainTiming(index, field, value) {
    setForm((current) => ({
      ...current,
      train_timings: current.train_timings.map((timing, timingIndex) => (
        timingIndex === index ? { ...timing, [field]: value } : timing
      )),
    }))
    setDirty(true)
  }
  function addTrainTiming() {
    setForm((current) => ({
      ...current,
      train_timings: [...current.train_timings, {
        train_no: '',
        train_name: '',
        from: '',
        to: '',
        departure: '',
        arrival: '',
        day: '',
      }],
    }))
    setDirty(true)
  }
  function removeTrainTiming(index) {
    setForm((current) => ({
      ...current,
      train_timings: current.train_timings.filter((_, timingIndex) => timingIndex !== index),
    }))
    setDirty(true)
  }
  async function chooseDayPhoto(index, event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      validatePackageItineraryImageFile(file)
    } catch (uploadError) {
      setDayPhotoErrors((current) => ({ ...current, [index]: packageImageErrorMessage(uploadError) }))
      return
    }

    setDayPhotoErrors((current) => ({ ...current, [index]: '' }))
    setDayPhotoUploading(index)
    try {
      const uploaded = await uploadPackageImage(file)
      dayPhotoUploadUrls.current.add(uploaded.secure_url)
      updateDay(index, 'image_url', uploaded.secure_url)
    } catch (uploadError) {
      setDayPhotoErrors((current) => ({ ...current, [index]: packageImageErrorMessage(uploadError) }))
    } finally {
      setDayPhotoUploading(null)
    }
  }
  function moveDay(index, offset) {
    setForm((current) => {
      const itinerary = [...current.itinerary]
      const target = index + offset
      if (target < 0 || target >= itinerary.length) return current
      ;[itinerary[index], itinerary[target]] = [itinerary[target], itinerary[index]]
      return { ...current, itinerary: itinerary.map((day, dayIndex) => ({ ...day, day: dayIndex + 1 })) }
    })
    setDayPhotoErrors({})
    setDirty(true)
  }
  function addDay() {
    setForm((current) => ({
      ...current,
      itinerary: [...current.itinerary, {
        day: current.itinerary.length + 1,
        title: '',
        description: '',
        image_url: '',
        highlights: '',
        stay: '',
        meals: '',
      }],
    }))
    setDirty(true)
  }
  function removeDay(index) {
    setForm((current) => ({ ...current, itinerary: current.itinerary.filter((_, dayIndex) => dayIndex !== index).map((day, dayIndex) => ({ ...day, day: dayIndex + 1 })) }))
    setDayPhotoErrors({})
    setDirty(true)
  }
  function updateBatch(index, field, value) {
    setForm((current) => {
      const batches = current.batches.map((batch, batchIndex) => (
        batchIndex === index ? { ...batch, [field]: value } : batch
      ))
      return {
        ...current,
        batches: batches.sort((left, right) => (left.departure_date || '').localeCompare(right.departure_date || '')),
      }
    })
    setDirty(true)
  }
  function addBatch() {
    setForm((current) => ({
      ...current,
      batches: [...current.batches, { departure_date: '', return_date: '', price_override: '' }],
    }))
    setDirty(true)
  }
  function removeBatch(index) {
    const batch = form.batches[index]
    if (batch?.id && !window.confirm('Remove this departure batch? Existing enquiries will retain their saved departure details.')) return
    setForm((current) => ({ ...current, batches: current.batches.filter((_, batchIndex) => batchIndex !== index) }))
    setDirty(true)
  }
  function validate() {
    const next = {}
    if (!form.name.trim()) next.name = 'Package name is required.'
    else if (!slugifyPackage(id || savedPackageId ? form.slug : form.name)) next.name = 'Package name must produce a valid URL.'
    const selectedIds = Array.isArray(form.destination_ids) && form.destination_ids.length
      ? form.destination_ids
      : form.destination_id
        ? [form.destination_id]
        : []
    const validSelectedIds = selectedIds.filter((destId) => destinations.some((item) => item.id === destId))
    if (!validSelectedIds.length) next.destination_id = 'Select at least one valid destination.'
    if (!isEmptyPrice(form.price) && (!Number.isFinite(Number(form.price)) || Number(form.price) < 0)) next.price = 'Enter a non-negative price.'
    if (!Number.isInteger(Number(form.duration_days)) || Number(form.duration_days) < 1) next.duration_days = 'Duration must be at least 1 day.'
    if (form.duration_nights !== '' && (!Number.isInteger(Number(form.duration_nights)) || Number(form.duration_nights) < 0)) next.duration_nights = 'Enter a valid number of nights.'
    if (form.itinerary.some((day) => !day.title.trim() || !day.description.trim())) next.itinerary = 'Every itinerary day needs a title and description.'
    if (form.departure_type === 'fixed') {
      const departureErrors = validateDepartureBatches(form.batches, {
        today: getDepartureCalendarDate(),
        allowIncomplete: form.status !== 'published',
        requireUpcoming: form.status === 'published',
        packagePrice: isEmptyPrice(form.price) ? null : Number(form.price),
      })
      if (departureErrors.length) next.batches = departureErrors[0]
    }
    setErrors(next)
    if (Object.keys(next).length) {
      const basicError = next.name || next.slug || next.destination_id || next.price || next.duration_days || next.duration_nights
      setActiveTab(basicError ? 0 : next.batches ? 1 : next.itinerary ? 2 : activeTab)
      return false
    }
    return true
  }

  async function save() {
    if (uploadingRef.current || uploading || dayPhotoUploading !== null || hotelPhotoUploading !== null) return
    if (!validate()) return
    setSaving(true)
    setSaveError('')
    try {
      const selectedIds = (Array.isArray(form.destination_ids) && form.destination_ids.length
        ? form.destination_ids
        : form.destination_id
          ? [form.destination_id]
          : []
      ).filter((destId) => destinations.some((item) => item.id === destId))
      const saved = await savePackageWithItinerary(id || savedPackageId || null, {
        ...form,
        destination_id: selectedIds[0] || '',
        destination_ids: selectedIds,
        slug: id || savedPackageId ? form.slug : slugifyPackage(form.name),
        name: form.name.trim(),
        price: isEmptyPrice(form.price) ? null : Number(form.price),
        duration_days: Number(form.duration_days),
        duration_nights: form.duration_nights === '' ? null : Number(form.duration_nights),
        inclusions: form.inclusions.map((item) => item.trim()).filter(Boolean),
        exclusions: form.exclusions.map((item) => item.trim()).filter(Boolean),
        notes: form.notes.map((item) => item.trim()).filter(Boolean),
        gallery_image_urls: form.gallery_image_urls.map((item) => item.trim()).filter(Boolean),
      }, form.itinerary, expectedUpdatedAt)
      const packageId = saved.package.id
      dayPhotoUploadUrls.current = new Set()
      hotelPhotoUploadUrls.current = new Set()
      setSavedPackageId(packageId)
      setExpectedUpdatedAt(saved.package.updated_at || expectedUpdatedAt)
      try {
        const imageUpdatedAt = await savePackageImages(packageId, [
          ...(coverImage ? [{ ...coverImage, image_type: 'cover', sort_order: 0 }] : []),
          ...galleryImages.map((image, index) => ({ ...image, image_type: 'gallery', sort_order: index })),
        ], saved.package.updated_at)
        setExpectedUpdatedAt(imageUpdatedAt)
      } catch (imageSaveException) {
        setActiveTab(3)
        setSaveError(`Package was saved, but its image references were not saved. Save again to retry: ${packageImageErrorMessage(imageSaveException)}`)
        return
      }
      clearDraft()
      setDirty(false)
      navigate('/admin/packages', { state: { notice: `Package ${id || savedPackageId ? 'updated' : 'created'} with image references saved.` } })
    } catch (saveException) {
      setSaveError(packageErrorMessage(saveException))
    } finally {
      setSaving(false)
    }
  }

  function handleLeave(next) {
    if (dirty && next === '/admin/packages') {
      const hasUploadedAssets = Boolean(
        coverImage?.cloudinary_public_id
        || galleryImages.some((image) => image.cloudinary_public_id)
        || form.itinerary.some((day) => dayPhotoUploadUrls.current.has(day.image_url))
        || form.hotels.some((hotel) => hotelPhotoUploadUrls.current.has(hotel.image_url)),
      )
      const message = hasUploadedAssets
        ? 'Discard unsaved changes? Uploaded Cloudinary assets will remain in Cloudinary without a package association.'
        : 'Discard unsaved changes?'
      if (!window.confirm(message)) return false
    }
    clearDraft()
    return true
  }

  async function chooseCover(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (uploadingRef.current) return
    uploadingRef.current = true
    setUploading(true)
    setUploadingKind('cover')
    setImageUploadNotice('')
    setErrors((current) => ({ ...current, cover: '' }))
    try {
      const uploaded = await uploadPackageImage(file)
      const image = {
        ...uploaded,
        alt_text: form.name.trim() || file.name.replace(/\.[^.]+$/, ''),
        image_type: 'cover',
        sort_order: 0,
      }
      imageRefsByUrl.current.set(image.secure_url, image)
      setCoverImage(image)
      setForm((current) => ({ ...current, cover_image_url: image.secure_url }))
      setDirty(true)
      setImageUploadNotice('Cover uploaded to Cloudinary. Save the package to persist its association.')
    } catch (uploadError) {
      setErrors((current) => ({ ...current, cover: packageImageErrorMessage(uploadError) }))
    } finally {
      uploadingRef.current = false
      setUploading(false)
      setUploadingKind('')
    }
  }

  async function chooseGallery(event) {
    const files = [...(event.target.files || [])]
    event.target.value = ''
    if (!files.length || uploadingRef.current) return
    uploadingRef.current = true
    setUploading(true)
    setUploadingKind('gallery')
    setImageUploadNotice('')
    setErrors((current) => ({ ...current, gallery: '' }))
    let updatedGallery = [...galleryImages]
    try {
      for (const file of files) {
        const uploaded = await uploadPackageImage(file)
        const image = {
          ...uploaded,
          alt_text: form.name.trim() || file.name.replace(/\.[^.]+$/, ''),
          image_type: 'gallery',
          sort_order: updatedGallery.length,
        }
        imageRefsByUrl.current.set(image.secure_url, image)
        updatedGallery = [...updatedGallery, image]
        setGalleryImages(updatedGallery)
        setForm((current) => ({
          ...current,
          gallery_image_urls: updatedGallery.map((item) => item.secure_url),
        }))
        setGalleryUrlText(updatedGallery.map((item) => item.secure_url).join('\n'))
        setDirty(true)
      }
      setImageUploadNotice(`${files.length} gallery image${files.length === 1 ? '' : 's'} uploaded to Cloudinary. Save the package to persist their associations.`)
    } catch (uploadError) {
      setErrors((current) => ({ ...current, gallery: packageImageErrorMessage(uploadError) }))
    } finally {
      uploadingRef.current = false
      setUploading(false)
      setUploadingKind('')
    }
  }

  function setGalleryUrls(value) {
    setGalleryUrlText(value)
    const urls = [...new Set(value.split(/\r?\n/).map((url) => url.trim()).filter(Boolean))]
    const images = urls.map((url, index) => imageRefsByUrl.current.get(url) || ({
      cloudinary_public_id: null,
      secure_url: url,
      alt_text: `${form.name || 'Package'} gallery image ${index + 1}`,
      image_type: 'gallery',
      sort_order: index,
      legacy: true,
    }))
    setGalleryImages(images)
    setValue('gallery_image_urls', urls)
  }
  function removeGalleryImage(index) {
    const image = galleryImages[index]
    if (image?.cloudinary_public_id) imageRefsByUrl.current.delete(image.secure_url)
    const images = galleryImages.filter((_, itemIndex) => itemIndex !== index)
    setGalleryImages(images)
    const urls = images.map((item) => item.secure_url)
    setGalleryUrlText(urls.join('\n'))
    setValue('gallery_image_urls', urls)
  }
  function moveGalleryImage(index, offset) {
    const target = index + offset
    if (target < 0 || target >= galleryImages.length) return
    const images = [...galleryImages]
    ;[images[index], images[target]] = [images[target], images[index]]
    setGalleryImages(images)
    setGalleryUrlText(images.map((image) => image.secure_url).join('\n'))
    setValue('gallery_image_urls', images.map((image) => image.secure_url))
  }
  function updateImageAlt(imageType, index, value) {
    if (imageType === 'cover') {
      setCoverImage((current) => current ? { ...current, alt_text: value } : current)
      if (coverImage?.cloudinary_public_id) {
        imageRefsByUrl.current.set(coverImage.secure_url, { ...coverImage, alt_text: value })
      }
    } else {
      setGalleryImages((current) => current.map((image, imageIndex) => imageIndex === index
        ? { ...image, alt_text: value }
        : image))
      const image = galleryImages[index]
      if (image?.cloudinary_public_id) imageRefsByUrl.current.set(image.secure_url, { ...image, alt_text: value })
    }
    setDirty(true)
  }
  function updateCoverUrl(value) {
    const url = value.trim()
    const knownImage = imageRefsByUrl.current.get(url)
    const image = url
      ? { ...(knownImage || {}), secure_url: url, alt_text: knownImage?.alt_text || `${form.name || 'Package'} cover`, image_type: 'cover', sort_order: 0, legacy: !knownImage }
      : null
    setCoverImage(image)
    if (knownImage) {
      const gallery = galleryImages.filter((item) => item.secure_url !== url)
      setGalleryImages(gallery)
      setGalleryUrlText(gallery.map((item) => item.secure_url).join('\n'))
      setForm((current) => ({
        ...current,
        cover_image_url: value,
        gallery_image_urls: gallery.map((item) => item.secure_url),
      }))
      setDirty(true)
    } else {
      setValue('cover_image_url', value)
    }
  }
  function clearCoverImage() {
    setCoverImage(null)
    setValue('cover_image_url', '')
  }
  function updateCoverImageFromGallery(url) {
    const image = imageRefsByUrl.current.get(url)
    if (!image) return
    setCoverImage({ ...image, image_type: 'cover', sort_order: 0 })
    const gallery = galleryImages.filter((item) => item.secure_url !== url)
    setGalleryImages(gallery)
    setGalleryUrlText(gallery.map((item) => item.secure_url).join('\n'))
    setForm((current) => ({
      ...current,
      cover_image_url: url,
      gallery_image_urls: gallery.map((item) => item.secure_url),
    }))
    setDirty(true)
  }
  function updateGalleryImageAlt(index, value) {
    updateImageAlt('gallery', index, value)
  }
  function updateCoverImageAlt(value) {
    updateImageAlt('cover', 0, value)
  }
  function clearCoverSelection() {
    clearCoverImage()
    setImageUploadNotice('')
  }
  function coverFileStatus() {
    return uploadingKind === 'cover' ? 'Uploading cover…' : 'Upload a JPG, PNG or WebP image up to 5 MB.'
  }
  function galleryFileStatus() {
    return uploadingKind === 'gallery' ? 'Uploading gallery images…' : 'Upload JPG, PNG or WebP images up to 5 MB each.'
  }

  const selectedDestinationIds = Array.isArray(form.destination_ids) && form.destination_ids.length
    ? form.destination_ids
    : form.destination_id
      ? [form.destination_id]
      : []
  const selectedDestinations = selectedDestinationIds
    .map((destId) => destinations.find((item) => item.id === destId))
    .filter(Boolean)
  const selectedDestination = selectedDestinations[0] || null
  const coverSource = coverImage?.secure_url || packageImage({
    slug: form.slug,
    gallery_image_urls: form.gallery_image_urls,
    destination: selectedDestination,
  })

  if (loading) {
    return <div className="empty-state" role="status"><Package size={30} /><h3>Loading package</h3><p>Fetching package and destination records from Supabase…</p></div>
  }
  if (loadError) {
    return <><PageHeader title={id ? 'Edit package' : 'Add package'} subtitle="Package and itinerary editor" /><div className="form-error" role="alert"><AlertCircle size={16} />{loadError}</div><button type="button" className="admin-secondary" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>Try again</button></>
  }

  async function chooseItineraryPdf(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setPdfUploadError('')
    setPdfUploadNotice('')
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '')
    if (!isPdf) {
      setPdfUploadError('Please select a valid PDF file (.pdf).')
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      setPdfUploadError('Itinerary PDF must be 5 MB or smaller.')
      return
    }
    setPdfUploading(true)
    try {
      const publicUrl = await uploadPackageItineraryPdf(file, form.slug || slugifyPackage(form.name) || 'package')
      setValue('itinerary_pdf_url', publicUrl)
      setPdfUploadNotice('Itinerary PDF uploaded. Save the package to keep this link.')
    } catch (uploadError) {
      setPdfUploadError(packageErrorMessage(uploadError))
    } finally {
      setPdfUploading(false)
    }
  }

  function clearItineraryPdf() {
    setValue('itinerary_pdf_url', '')
    setPdfUploadError('')
    setPdfUploadNotice('Itinerary PDF removed. Save the package to apply this change.')
  }

  const itineraryPdfFilename = (() => {
    if (!form.itinerary_pdf_url) return ''
    try {
      return decodeURIComponent(new URL(form.itinerary_pdf_url).pathname.split('/').pop() || 'itinerary.pdf')
    } catch {
      return form.itinerary_pdf_url.split('/').pop() || 'itinerary.pdf'
    }
  })()

  return (
    <><div className="form-titlebar"><Link to="/admin/packages" onClick={(event) => { if (uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null || !handleLeave('/admin/packages')) event.preventDefault() }}><ChevronLeft size={17} />Packages</Link><div><button type="button" className="admin-secondary" disabled={saving || uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null} onClick={() => { if (handleLeave('/admin/packages')) navigate('/admin/packages') }}>Cancel</button><button type="button" className="admin-primary" onClick={save} disabled={saving || uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null}>{saving ? 'Saving…' : uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null ? 'Uploading…' : 'Save package'}</button></div></div>
      <PageHeader title={id ? 'Edit package' : 'Add package'} subtitle="Package and itinerary editor" />
      <div className="package-form-layout"><aside className="form-tabs">{tabs.map((tab, index) => <button type="button" key={tab} className={activeTab === index ? 'active' : ''} disabled={uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null} onClick={() => setActiveTab(index)}><span>{index + 1}</span>{tab}{index < activeTab && <Check size={15} />}</button>)}</aside>
        <section className="package-form-panel">
          {saveError && <div className="form-error" role="alert"><AlertCircle size={16} /><span>{saveError}</span></div>}
          {activeTab === 0 && <div className="form-section"><div className="form-section-heading"><span>01</span><div><h2>Basic information</h2><p>Core details shown in package listings.</p></div></div><div className="form-grid">
            <Field label="Package name" error={errors.name} className="span-2"><input required value={form.name} onChange={(event) => updateName(event.target.value)} placeholder="e.g. Kashmir, Slowly" /></Field>
            <div className="admin-field span-2 destination-multiselect">
              <span>Destinations <small className="field-label-meta">(select one or more)</small></span>
              {selectedDestinations.length > 0 && (
                <div className="destination-selected-chips" aria-label="Selected destinations">
                  {selectedDestinations.map((item, index) => (
                    <span className="destination-chip" key={item.id}>
                      <span>{item.name}{item.is_published ? '' : ' (unpublished)'}</span>
                      {index === 0 && <em className="destination-chip-primary">Primary</em>}
                      <button
                        type="button"
                        onClick={() => removeDestination(item.id)}
                        aria-label={`Remove ${item.name}`}
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="destination-option-grid" role="group" aria-label="Assign destinations">
                {destinations.map((item) => {
                  const checked = selectedDestinationIds.includes(item.id)
                  return (
                    <label
                      key={item.id}
                      className={checked ? 'destination-option-pill is-selected' : 'destination-option-pill'}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleDestination(item.id)}
                      />
                      <span>{item.name}{item.is_published ? '' : ' (unpublished)'}</span>
                      {checked && <Check size={14} aria-hidden="true" />}
                    </label>
                  )
                })}
              </div>
              <small className="field-hint">The first selected destination is kept as the primary destination for backward compatibility.</small>
              {errors.destination_id && <small className="field-error">{errors.destination_id}</small>}
            </div>
            <Field label="Category"><input value={form.category} onChange={(event) => setValue('category', event.target.value)} placeholder="Mountains" /></Field>
            <Field label="Starting price" error={errors.price}><input type="number" min="0" step="any" value={form.price} onChange={(event) => setValue('price', event.target.value)} onWheel={(event) => event.currentTarget.blur()} placeholder="25000" /><small className="field-hint">Optional. Leave empty to display "Call for price" on the website.</small></Field>
            <Field label="Price basis"><select value={form.price_basis} onChange={(event) => setValue('price_basis', event.target.value)}><option>Per person</option><option>Per couple</option><option>Per group</option></select></Field>
            <Field label="Duration in days" error={errors.duration_days}><input type="number" min="1" step="1" required value={form.duration_days} onChange={(event) => setValue('duration_days', event.target.value)} onWheel={(event) => event.currentTarget.blur()} /></Field>
            <Field label="Duration in nights" error={errors.duration_nights}><input type="number" min="0" step="1" value={form.duration_nights} onChange={(event) => setValue('duration_nights', event.target.value)} onWheel={(event) => event.currentTarget.blur()} /></Field>
            <Field label="Route">
              <input
                type="text"
                value={form.route || ''}
                onChange={(event) => setValue('route', event.target.value)}
                placeholder="e.g., Sarahan • Tabo • Kaza • Kalpa • Shimla"
              />
              <small className="field-hint">Optional. Shown concisely on package cards (max 2 lines).</small>
            </Field>
            <Field label="Starting locations">
              <input
                type="text"
                value={form.starting_locations || ''}
                onChange={(event) => setValue('starting_locations', event.target.value)}
                placeholder="e.g., Ex. Ahmedabad, Vadodara, Surat"
              />
              <small className="field-hint">Optional. Departure hubs displayed as a compact badge on cards.</small>
            </Field>
            <Field label="Short description" className="span-2">
              <textarea
                rows="3"
                maxLength="240"
                value={form.short_description || ''}
                onChange={(event) => setValue('short_description', event.target.value)}
                placeholder={'One highlight per line — e.g.\nVisit Key Monastery & Chicham Bridge\n5 Sunday departures with train included'}
              />
              <small className="field-hint">Each new line displays as a bullet point on the website. A single line displays normally.</small>
            </Field>
            <Field label="Detailed description" className="span-2">
              <textarea
                rows="6"
                value={form.detailed_description || ''}
                onChange={(event) => setValue('detailed_description', event.target.value)}
                placeholder={'Enter one point per line — e.g.\nRoute: Sarahan · Tabo · Kaza · Kalpa\nIncludes stays, breakfast and dinner\nOptional upgrades available on request'}
              />
              <small className="field-hint">Each new line becomes a clean bullet point on the package detail page (leading -, •, or * markers are stripped automatically).</small>
            </Field>
          </div>{destinations.length === 0 && <div className="form-error"><AlertCircle size={16} />Create a destination before adding packages.</div>}</div>}
          {activeTab === 1 && <div className="form-section"><div className="form-section-heading"><span>02</span><div><h2>Departure Schedule</h2><p>Choose flexible travel dates or publish scheduled group departures.</p></div></div>
            <div className="departure-type-options">
              <label className="check-row"><input type="radio" name="departure-type" value="flexible" checked={form.departure_type === 'flexible'} onChange={() => setValue('departure_type', 'flexible')} /><span><strong>Flexible Dates</strong><small>Customers choose their preferred travel date. Existing batches are retained if you switch back later.</small></span></label>
              <label className="check-row"><input type="radio" name="departure-type" value="fixed" checked={form.departure_type === 'fixed'} onChange={() => setValue('departure_type', 'fixed')} /><span><strong>Fixed Departures</strong><small>Offer scheduled dates. There are no seat or capacity limits.</small></span></label>
            </div>
            {form.departure_type === 'fixed' && <>
              {errors.batches && <div className="form-error" role="alert"><AlertCircle size={16} />{errors.batches}</div>}
              <p className="departure-price-note">Standard package price: {formatDeparturePrice(form.price)}{form.price_basis ? ` ${form.price_basis.toLowerCase()}` : ''}. Leave an override empty to use this price.</p>
              <div className="departure-batch-list">{form.batches.map((batch, index) => (
                <article className="departure-batch-editor" key={batch.id || `new-${index}`}>
                  <div className="departure-batch-fields">
                    <Field label="Departure date"><input type="date" min={getDepartureCalendarDate()} value={batch.departure_date || ''} onChange={(event) => updateBatch(index, 'departure_date', event.target.value)} /></Field>
                    <Field label="Return date"><input type="date" min={batch.departure_date || getDepartureCalendarDate()} value={batch.return_date || ''} onChange={(event) => updateBatch(index, 'return_date', event.target.value)} /></Field>
                    <Field label="Optional price override"><input type="number" min="0" step="any" value={batch.price_override ?? ''} onChange={(event) => updateBatch(index, 'price_override', event.target.value)} placeholder="Uses package price" /><small>{formatDeparturePrice(getEffectiveDeparturePrice(batch, form.price))}{form.price_basis ? ` ${form.price_basis.toLowerCase()}` : ''}</small></Field>
                  </div>
                  <button type="button" className="admin-secondary departure-remove-button" onClick={() => removeBatch(index)}><Trash2 size={15} />Remove batch</button>
                </article>
              ))}</div>
              <button type="button" className="admin-secondary" onClick={addBatch}><Plus size={16} />Add Batch</button>
            </>}
          </div>}
          {activeTab === 2 && <div className="form-section"><div className="form-section-heading"><span>03</span><div><h2>Itinerary</h2><p>Add, reorder and describe each travel day.</p></div></div>{errors.itinerary && <div className="form-error"><AlertCircle size={16} />{errors.itinerary}</div>}<div className="itinerary-list">{form.itinerary.map((day, index) => <article key={day.id || index}>
            <div className="day-number"><GripVertical size={16} /><span>Day {index + 1}</span></div>
            <div className="day-fields">
              <input aria-label={`Day ${index + 1} title`} value={day.title} onChange={(event) => updateDay(index, 'title', event.target.value)} placeholder="Day title" />
              <textarea aria-label={`Day ${index + 1} description`} rows="2" value={day.description} onChange={(event) => updateDay(index, 'description', event.target.value)} placeholder="Describe this day" />
              <textarea aria-label={`Day ${index + 1} highlights`} rows="3" value={day.highlights || ''} onChange={(event) => updateDay(index, 'highlights', event.target.value)} placeholder="Highlights (one per line or separated by semicolons)" />
              <input aria-label={`Day ${index + 1} overnight stay`} value={day.stay || ''} onChange={(event) => updateDayStay(index, event.target.value)} placeholder="Overnight stay (optional)" />
              <input aria-label={`Day ${index + 1} meals`} value={day.meals || ''} onChange={(event) => updateDay(index, 'meals', event.target.value)} placeholder="Meals (optional, e.g. Breakfast, Dinner)" />
              <div className="day-photo-field">
                <label htmlFor={`day-photo-${index}`}>Day photo</label>
                <input id={`day-photo-${index}`} type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" disabled={saving || dayPhotoUploading !== null} onChange={(event) => chooseDayPhoto(index, event)} />
                <small className="image-upload-note">Max 500 KB</small>
                {dayPhotoErrors[index] && <small className="field-error" role="alert">{dayPhotoErrors[index]}</small>}
                {day.image_url && <div className="day-photo-preview"><img src={day.image_url} alt={`Day ${index + 1} itinerary preview`} /><button type="button" className="admin-secondary" disabled={saving || dayPhotoUploading !== null} onClick={() => updateDay(index, 'image_url', '')}>Remove photo</button></div>}
                {dayPhotoUploading === index && <small className="image-upload-note" role="status">Uploading photo…</small>}
              </div>
            </div>
            <div className="day-actions"><button type="button" disabled={dayPhotoUploading !== null || index === 0} onClick={() => moveDay(index, -1)} aria-label="Move day up"><ChevronLeft size={16} /></button><button type="button" disabled={dayPhotoUploading !== null || index === form.itinerary.length - 1} onClick={() => moveDay(index, 1)} aria-label="Move day down"><ChevronRight size={16} /></button><button type="button" disabled={dayPhotoUploading !== null} onClick={() => removeDay(index)} aria-label="Remove day"><Trash2 size={16} /></button></div>
          </article>)}</div><button type="button" className="admin-secondary" disabled={dayPhotoUploading !== null} onClick={addDay}><Plus size={16} />Add day</button></div>}
          {activeTab === 3 && <div className="form-section"><div className="form-section-heading"><span>04</span><div><h2>Images</h2><p>Uploaded images are stored in Cloudinary and linked to this package when you save.</p></div></div><div className="image-editor">
            {imageUploadNotice && <div className="saved-indicator package-notice span-2" role="status"><Check size={15} />{imageUploadNotice}</div>}
            <Field label="Cover image URL"><input type="url" value={form.cover_image_url} onChange={(event) => updateCoverUrl(event.target.value)} placeholder="https://" /></Field>
            <Field label="Select cover image"><input type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" disabled={uploading || saving} onChange={chooseCover} /><small className="image-upload-note">{coverFileStatus()}</small>{errors.cover && <small className="field-error" role="alert">{errors.cover}</small>}<div className="cover-preview">{coverSource ? <img src={coverSource} alt={coverImage?.alt_text || 'Package cover preview'} /> : <div><Upload size={24} /><span>Select cover image</span></div>}</div>{coverImage && <><div className="admin-field"><span>Cover alt text</span><input value={coverImage.alt_text || ''} onChange={(event) => updateCoverImageAlt(event.target.value)} /></div><button type="button" className="admin-secondary" disabled={uploading} onClick={clearCoverSelection}>Remove cover image</button></>}</Field>
            <Field label="Gallery image URLs (one per line)" className="span-2"><textarea rows="3" value={galleryUrlText} onChange={(event) => setGalleryUrls(event.target.value)} placeholder="https://example.com/image.jpg" /><div className="gallery-preview">{galleryImages.map((image, index) => <article key={`${image.cloudinary_public_id || image.secure_url}-${index}`}><div className="gallery-image-tile"><img src={image.secure_url} alt={image.alt_text || `Gallery image ${index + 1}`} /><div className="gallery-image-actions"><button type="button" disabled={uploading || index === 0} onClick={() => moveGalleryImage(index, -1)} aria-label={`Move gallery image ${index + 1} up`}><ChevronUp size={14} /></button><button type="button" disabled={uploading || index === galleryImages.length - 1} onClick={() => moveGalleryImage(index, 1)} aria-label={`Move gallery image ${index + 1} down`}><ChevronDown size={14} /></button>{image.cloudinary_public_id && <button type="button" disabled={uploading} onClick={() => updateCoverImageFromGallery(image.secure_url)} aria-label={`Use gallery image ${index + 1} as cover`}><Image size={14} /></button>}<button type="button" disabled={uploading} onClick={() => removeGalleryImage(index)} aria-label={`Remove gallery image ${index + 1}`}><Trash2 size={14} /></button></div></div><input value={image.alt_text || ''} aria-label={`Gallery image ${index + 1} alt text`} onChange={(event) => updateGalleryImageAlt(index, event.target.value)} /></article>)}</div></Field>
            <Field label="Select gallery images" className="span-2"><input type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" multiple disabled={uploading || saving} onChange={chooseGallery} /><small className="image-upload-note">{galleryFileStatus()}</small>{errors.gallery && <small className="field-error" role="alert">{errors.gallery}</small>}<small className="image-upload-note">Removing or replacing an image removes its package reference only. Cloudinary assets are not deleted.</small></Field>
          </div></div>}
          {activeTab === 4 && <div className="form-section"><div className="form-section-heading"><span>05</span><div><h2>Additional details</h2><p>Clarify inclusions, exclusions and terms.</p></div></div><div className="detail-lists">{[['inclusions','Inclusions'],['exclusions','Exclusions'],['notes','Important travel notes']].map(([field, label]) => <section key={field}><h3>{label}</h3>{form[field].map((item, index) => <div className="list-editor" key={index}><input value={item} onChange={(event) => setList(field, index, event.target.value)} /><button type="button" onClick={() => removeList(field, index)}><Trash2 size={15} /></button></div>)}<button type="button" className="add-inline" onClick={() => addList(field)}><Plus size={14} />Add item</button></section>)}</div><Field label="Pricing terms" className="pricing-field"><textarea rows="5" value={form.pricing_terms || ''} onChange={(event) => setValue('pricing_terms', event.target.value)} /></Field><Field label="Legacy hotel options (kept for existing packages)" className="pricing-field"><textarea rows="4" value={form.hotel_options || ''} onChange={(event) => setValue('hotel_options', event.target.value)} placeholder="One hotel per line (e.g. Taj Fort Aguada, Goa). Optional custom link: Name | https://..." /></Field>
          <section className="hotel-cards-editor pricing-field">
            <div className="hotel-cards-editor-heading"><div><h3>Hotel cards</h3><p>Optional structured hotel details shown instead of the legacy list when added.</p></div><button type="button" className="admin-secondary" disabled={hotelPhotoUploading !== null} onClick={addHotel}><Plus size={15} />Add hotel</button></div>
            {form.hotels.map((hotel, index) => (
              <article className="hotel-card-editor" key={hotel.id || `new-hotel-${index}`}>
                <div className="hotel-card-editor-heading"><strong>Hotel {index + 1}</strong><div>
                  <button type="button" className="admin-secondary" disabled={hotelPhotoUploading !== null || index === 0} onClick={() => moveHotel(index, -1)} aria-label={`Move hotel ${index + 1} up`}><ChevronUp size={14} /></button>
                  <button type="button" className="admin-secondary" disabled={hotelPhotoUploading !== null || index === form.hotels.length - 1} onClick={() => moveHotel(index, 1)} aria-label={`Move hotel ${index + 1} down`}><ChevronDown size={14} /></button>
                  <button type="button" className="admin-secondary" disabled={hotelPhotoUploading !== null} onClick={() => removeHotel(index)} aria-label={`Remove hotel ${index + 1}`}><Trash2 size={14} /></button>
                </div></div>
                <div className="hotel-card-editor-grid">
                  <div className="hotel-editor-field hotel-room-photo-field">
                    <label htmlFor={`hotel-room-photo-${index}`}>Room photo</label>
                    <input id={`hotel-room-photo-${index}`} type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" disabled={saving || hotelPhotoUploading !== null} onChange={(event) => chooseHotelPhoto(index, event)} />
                    <small className="image-upload-note">Max 500 KB</small>
                    {hotelPhotoErrors[index] && <small className="field-error" role="alert">{hotelPhotoErrors[index]}</small>}
                    {hotel.image_url && <div className="hotel-room-photo-preview"><img src={hotel.image_url} alt={`${hotel.name || `Hotel ${index + 1}`} room preview`} /><button type="button" className="admin-secondary" disabled={saving || hotelPhotoUploading !== null} onClick={() => updateHotel(index, 'image_url', '')}>Remove photo</button></div>}
                    {hotelPhotoUploading === index && <small className="image-upload-note" role="status">Uploading photo…</small>}
                  </div>
                  <label className="hotel-editor-field">Nights<input value={hotel.nights || ''} onChange={(event) => updateHotel(index, 'nights', event.target.value)} placeholder="e.g. 3 nights" /></label>
                  <label className="hotel-editor-field">City<input value={hotel.city || ''} onChange={(event) => updateHotel(index, 'city', event.target.value)} placeholder="e.g. Manali" /></label>
                  <label className="hotel-editor-field">Hotel name<input value={hotel.name || ''} onChange={(event) => updateHotel(index, 'name', event.target.value)} placeholder="Hotel name" /></label>
                  <label className="hotel-editor-field">Day label<input value={hotel.day_label || ''} onChange={(event) => updateHotel(index, 'day_label', event.target.value)} placeholder="e.g. Day 2 or Day 4 to 6" /></label>
                  <label className="hotel-editor-field">Meals<input value={hotel.meals || ''} onChange={(event) => updateHotel(index, 'meals', event.target.value)} placeholder="e.g. Breakfast and dinner" /></label>
                  <label className="hotel-editor-field">Category (optional)<input value={hotel.category || ''} onChange={(event) => updateHotel(index, 'category', event.target.value)} placeholder="e.g. 4-star" /></label>
                  <label className="hotel-editor-field">Map URL<input type="url" value={hotel.map_url || ''} onChange={(event) => updateHotel(index, 'map_url', event.target.value)} placeholder="https://maps.google.com/..." /></label>
                  <label className="check-row hotel-similar-toggle"><input type="checkbox" checked={hotel.is_or_similar === true} onChange={(event) => updateHotel(index, 'is_or_similar', event.target.checked)} /><span><strong>“or similar”</strong><small>Show that an equivalent hotel may be provided.</small></span></label>
                </div>
              </article>
            ))}
          </section>
          <section className="train-timings-editor pricing-field">
            <div className="train-timings-editor-heading">
              <div><h3>Train timings</h3><p>Optional schedule details. Existing legacy train timing text is preserved.</p></div>
              <button type="button" className="admin-secondary" onClick={addTrainTiming}><Plus size={15} />Add train</button>
            </div>
            {form.train_timings.map((timing, index) => (
              <article className="train-timing-editor-row" key={`train-${index}`}>
                <div className="train-timing-editor-row-heading">
                  <strong>Train {index + 1}</strong>
                  <button type="button" className="admin-secondary" onClick={() => removeTrainTiming(index)} aria-label={`Remove train timing ${index + 1}`}><Trash2 size={14} />Remove</button>
                </div>
                <div className="train-timing-editor-grid">
                  <label>Train No.<input value={timing.train_no} onChange={(event) => updateTrainTiming(index, 'train_no', event.target.value)} placeholder="e.g. 12951" /></label>
                  <label>Train Name<input value={timing.train_name} onChange={(event) => updateTrainTiming(index, 'train_name', event.target.value)} placeholder="e.g. Mumbai Rajdhani" /></label>
                  <label>From<input value={timing.from} onChange={(event) => updateTrainTiming(index, 'from', event.target.value)} placeholder="Origin station" /></label>
                  <label>To<input value={timing.to} onChange={(event) => updateTrainTiming(index, 'to', event.target.value)} placeholder="Destination station" /></label>
                  <label>Departure<input value={timing.departure} onChange={(event) => updateTrainTiming(index, 'departure', event.target.value)} placeholder="e.g. 17:00" /></label>
                  <label>Arrival<input value={timing.arrival} onChange={(event) => updateTrainTiming(index, 'arrival', event.target.value)} placeholder="e.g. 08:35" /></label>
                  <label>Day<input value={timing.day} onChange={(event) => updateTrainTiming(index, 'day', event.target.value)} placeholder="e.g. Day 1" /></label>
                </div>
              </article>
            ))}
          </section>
          <div className="admin-field pricing-field itinerary-pdf-field">
            <span>Itinerary PDF</span>
            <input type="file" accept=".pdf,application/pdf" disabled={pdfUploading || saving} onChange={chooseItineraryPdf} />
            <small className="image-upload-note">{pdfUploading ? 'Uploading itinerary PDF…' : 'Upload a PDF file up to 5 MB.'}</small>
            {pdfUploadError && <small className="field-error" role="alert">{pdfUploadError}</small>}
            {pdfUploadNotice && <small className="image-upload-note" role="status">{pdfUploadNotice}</small>}
            {form.itinerary_pdf_url && (
              <div className="itinerary-pdf-current">
                <strong title={itineraryPdfFilename}>{itineraryPdfFilename}</strong>
                <div>
                  <a className="admin-secondary" href={form.itinerary_pdf_url} target="_blank" rel="noopener noreferrer"><Eye size={14} />View</a>
                  <button type="button" className="admin-secondary" disabled={pdfUploading || saving} onClick={clearItineraryPdf}><Trash2 size={14} />Remove</button>
                </div>
              </div>
            )}
          </div>
          </div>}
          {activeTab === 5 && <div className="form-section"><div className="form-section-heading"><span>06</span><div><h2>Preview & publish</h2><p>Review the package and choose its publication status.</p></div></div><div className="package-preview"><img src={coverSource} alt="" /><div><span>{selectedDestinations.length ? selectedDestinations.map((item) => item.name).join(', ') : 'Destination'}</span><h3>{form.name || 'Untitled package'}</h3>{renderAdminDescriptionPreview(form.short_description)}{(form.route?.trim() || form.starting_locations?.trim()) && <div className="preview-route-meta">{form.route?.trim() && <small>{form.route.trim()}</small>}{form.starting_locations?.trim() && <small className="preview-starting-badge">{form.starting_locations.trim()}</small>}</div>}<div><strong className={isEmptyPrice(form.price) ? 'call-for-price' : undefined}>{formatAdminPackagePrice(form.price)}</strong><small>{form.duration_days || '—'} days / {form.duration_nights === '' ? '—' : form.duration_nights} nights</small></div></div></div><div className="publish-options"><label className="check-row"><input type="checkbox" checked={!!form.is_featured} onChange={(event) => setValue('is_featured', event.target.checked)} /><span><strong>Featured package</strong><small>Only published packages with published destinations are eligible for public display.</small></span></label><label className="check-row"><input type="checkbox" checked={!!form.is_trending} onChange={(event) => setValue('is_trending', event.target.checked)} /><span><strong>Trending package</strong><small>Highlight this published package on the homepage hero.</small></span></label><Field label="Publication status"><select value={form.status} onChange={(event) => setValue('status', event.target.value)}><option value="draft">Draft / Unpublished</option><option value="published">Published</option><option value="archived">Archived</option></select></Field><Field label="Sort order (Packages page)"><input type="number" step="1" value={form.sort_order ?? 0} onChange={(event) => setValue('sort_order', event.target.value)} /></Field><Field label="Featured order (Homepage)"><input type="number" step="1" value={form.featured_order ?? 0} onChange={(event) => setValue('featured_order', event.target.value)} /></Field></div></div>}
          <div className="form-navigation"><button type="button" className="admin-secondary" disabled={activeTab === 0 || saving || uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null} onClick={() => setActiveTab((value) => value - 1)}><ChevronLeft size={16} />Back</button>{activeTab < tabs.length - 1 ? <button type="button" className="admin-primary" disabled={uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null} onClick={() => setActiveTab((value) => value + 1)}>Continue<ArrowRight size={16} /></button> : <button type="button" className="admin-primary" onClick={save} disabled={saving || uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null}>{saving ? 'Saving…' : uploading || pdfUploading || dayPhotoUploading !== null || hotelPhotoUploading !== null ? 'Uploading…' : <><Check size={16} />Save package</>}</button>}</div>
        </section>
      </div>
    </>
  )
}

function DestinationsPage() {
  const [destinations, setDestinations] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [editing, setEditing] = useState(null)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [uploadingCover, setUploadingCover] = useState(false)
  const [coverUploadError, setCoverUploadError] = useState('')
  const coverFileInputRef = useRef(null)
  const blank = { name: '', slug: '', description: '', cover_image_url: '', is_published: false }
  const [form, setForm] = useState(blank)
  const [error, setError] = useState('')

  const loadDestinations = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      setDestinations(await fetchDestinations())
    } catch (loadException) {
      setLoadError(destinationErrorMessage(loadException))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadDestinations()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [loadDestinations])

  function slugify(value) {
    return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  }

  function open(item = null) {
    setEditing(item)
    setForm(item ? {
      ...item,
      description: item.description || '',
      cover_image_url: item.cover_image_url || '',
      is_published: item.is_published === true,
    } : { ...blank })
    setIsModalOpen(true)
    setError('')
    setNotice('')
    setCoverUploadError('')
  }

  async function uploadDestinationCover(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    setCoverUploadError('')
    try {
      validatePackageImageFile(file)
    } catch (validationError) {
      setCoverUploadError(validationError.message)
      return
    }

    setUploadingCover(true)
    try {
      const uploaded = await uploadPackageImage(file)
      setForm((current) => ({ ...current, cover_image_url: uploaded.secure_url }))
    } catch (uploadError) {
      setCoverUploadError(packageImageErrorMessage(uploadError))
    } finally {
      setUploadingCover(false)
    }
  }

  async function save(event) {
    event.preventDefault()
    const slug = editing ? editing.slug : slugify(form.name)
    if (!form.name.trim()) { setError('Destination name is required.'); return }
    if (!slug) { setError('Destination name must produce a valid URL.'); return }

    const payload = {
      ...form,
      name: form.name.trim(),
      slug,
      description: form.description.trim(),
      cover_image_url: form.cover_image_url.trim(),
    }
    setSaving(true)
    setError('')
    try {
      if (editing) {
        await saveDestination(editing.id, payload, editing.updated_at)
        setNotice('Destination updated.')
      } else {
        await insertDestination(payload)
        setNotice('Destination added.')
      }
      setIsModalOpen(false)
      setEditing(null)
      await loadDestinations()
    } catch (saveException) {
      setError(destinationErrorMessage(saveException))
    } finally {
      setSaving(false)
    }
  }

  async function deleteCurrentDestination() {
    if (!editing) return
    if (!window.confirm(`Delete "${editing.name}"? This action cannot be undone.`)) return

    setDeleting(true)
    setError('')
    try {
      await removeDestination(editing.id, editing.updated_at)
      setNotice('Destination deleted.')
      setIsModalOpen(false)
      setEditing(null)
      await loadDestinations()
    } catch (deleteException) {
      setError(destinationErrorMessage(deleteException))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <><PageHeader title="Destinations" subtitle="Manage destination records and publication status." action={<button className="admin-primary" type="button" onClick={() => open()}><Plus size={16} />Add destination</button>} />
      {notice && <div className="saved-indicator destination-notice"><Check size={15} />{notice}</div>}
      <section className="admin-panel">
        {loading ? <div className="empty-state" role="status"><Compass size={30} /><h3>Loading destinations</h3><p>Fetching destination records from Supabase…</p></div>
          : loadError ? <div className="destination-load-error"><div className="form-error" role="alert"><AlertCircle size={16} />{loadError}</div><button type="button" className="admin-secondary" onClick={() => void loadDestinations()}>Try again</button></div>
            : destinations.length === 0 ? <div className="empty-state"><Compass size={30} /><h3>No destinations yet</h3><p>Add a destination to begin managing your records.</p><button type="button" className="admin-primary" onClick={() => open()}><Plus size={16} />Add destination</button></div>
              : <div className="destination-grid">{destinations.map((item) => <article key={item.id} className="destination-admin-card"><div className="destination-admin-image">{item.cover_image_url ? <img src={item.cover_image_url} alt="" /> : <Compass size={24} />}</div><div><span>DESTINATION · {item.slug}</span><h3>{item.name}</h3><p>{item.description || 'No description provided.'}</p><div className="destination-badges"><small className={item.is_published ? 'published' : ''}>{item.is_published ? 'Published' : 'Unpublished'}</small></div></div><button type="button" onClick={() => open(item)} aria-label={`Edit ${item.name}`}><Settings size={16} /></button></article>)}</div>}
      </section>
      {isModalOpen && <div className="admin-modal-backdrop">
        <section className="admin-modal" role="dialog" aria-modal="true" aria-labelledby="destination-modal-title">
          <div className="modal-heading">
            <div><span>DESTINATION</span><h2 id="destination-modal-title">{editing ? 'Edit destination' : 'Add destination'}</h2></div>
            <button type="button" onClick={() => setIsModalOpen(false)} aria-label="Close dialog"><X size={18} /></button>
          </div>
          <form onSubmit={save}>
            {error && <div className="form-error" role="alert"><AlertCircle size={16} />{error}</div>}
            <div className="form-grid">
              <Field label="Destination name" className="span-2">
                <input required value={form.name} onChange={(event) => setForm((current) => ({
                  ...current,
                  name: event.target.value,
                  ...(!editing ? { slug: slugify(event.target.value) } : {}),
                }))} />
              </Field>
              <Field label="Description" className="span-2">
                <textarea rows="4" value={form.description} onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))} />
              </Field>
              <Field label="Cover image URL" className="span-2">
                <input type="url" value={form.cover_image_url} onChange={(event) => setForm((current) => ({ ...current, cover_image_url: event.target.value }))} placeholder="https://" />
                <div>
                  <input ref={coverFileInputRef} type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" onChange={uploadDestinationCover} disabled={uploadingCover || saving || deleting} style={{ display: 'none' }} />
                  <button type="button" className="admin-secondary" onClick={() => coverFileInputRef.current?.click()} disabled={uploadingCover || saving || deleting}><Upload size={15} />{uploadingCover ? 'Uploading…' : 'Upload cover photo'}</button>
                </div>
                {coverUploadError && <small className="field-error" role="alert">{coverUploadError}</small>}
                {(() => { try { const url = new URL(form.cover_image_url.trim()); return ['http:', 'https:'].includes(url.protocol) ? <img src={url.href} alt="Destination cover preview" style={{ display: 'block', maxWidth: '140px', maxHeight: '90px', objectFit: 'cover', borderRadius: '6px', marginTop: '8px' }} /> : null } catch { return null } })()}
              </Field>
              <label className="check-row"><input type="checkbox" checked={form.is_published} onChange={(event) => setForm((current) => ({ ...current, is_published: event.target.checked }))} /><span>Published</span></label>
            </div>
            <div className="modal-actions">
              {editing && <button type="button" className="admin-secondary" onClick={deleteCurrentDestination} disabled={deleting || saving || uploadingCover}><Trash2 size={15} />{deleting ? 'Deleting…' : 'Delete'}</button>}
              <button type="button" className="admin-secondary" onClick={() => setIsModalOpen(false)} disabled={saving || deleting || uploadingCover}>Cancel</button>
              <button type="submit" className="admin-primary" disabled={saving || deleting || uploadingCover}>{saving ? 'Saving…' : 'Save destination'}</button>
            </div>
          </form>
        </section>
      </div>}
    </>
  )
}

function GalleryImageCard({ item, destinations, saving, removing, onSave, onUnpublish, onRemove }) {
  const [draft, setDraft] = useState(item)
  const cleanupPending = item.deletion_status && item.deletion_status !== 'active'
  const dirty = ['title', 'caption', 'alt_text', 'destination_id', 'is_published', 'sort_order']
    .some((key) => draft[key] !== item[key])
  const selectedDestination = destinations.find((destination) => destination.id === draft.destination_id)

  function updateField(key, value) {
    setDraft((current) => ({ ...current, [key]: value }))
  }

  return (
    <article className="gallery-admin-card">
      <img src={item.secure_url} alt={item.alt_text} loading="lazy" />
      <form className="gallery-admin-form" onSubmit={(event) => { event.preventDefault(); if (dirty) onSave(item.id, draft) }}>
        {cleanupPending && <div className={`gallery-card-deletion-status ${item.deletion_status}`} role="status">
          <strong>{item.deletion_status === 'cleanup_failed' ? 'Cloudinary cleanup failed' : 'Cloudinary cleanup pending'}</strong>
          <span>{item.cleanup_error || 'This image is unpublished and cannot be edited while cleanup is pending.'}</span>
        </div>}
        <fieldset className="gallery-admin-fields" disabled={cleanupPending || saving || !!removing}>
          <label>Title<input maxLength={120} value={draft.title || ''} onChange={(event) => updateField('title', event.target.value)} /></label>
          <label>Caption<textarea rows={2} maxLength={500} value={draft.caption || ''} onChange={(event) => updateField('caption', event.target.value)} /></label>
          <label>Alt text<input required maxLength={250} value={draft.alt_text || ''} onChange={(event) => updateField('alt_text', event.target.value)} /></label>
          <label>Destination
            <select value={draft.destination_id || ''} onChange={(event) => updateField('destination_id', event.target.value)}>
              <option value="">No destination</option>
              {destinations.map((destination) => <option key={destination.id} value={destination.id}>{destination.name}{destination.is_published ? '' : ' (draft)'}</option>)}
            </select>
          </label>
          <div className="gallery-admin-row">
            <label>Display order<input type="number" min="0" step="1" value={draft.sort_order} onChange={(event) => updateField('sort_order', event.target.value === '' ? '' : Number(event.target.value))} /></label>
            <label className="gallery-publish-toggle"><input type="checkbox" checked={draft.is_published === true} onChange={(event) => updateField('is_published', event.target.checked)} /><span>{draft.is_published ? 'Published' : 'Draft'}</span></label>
          </div>
          {draft.is_published && selectedDestination && !selectedDestination.is_published && <small className="gallery-destination-warning">Public visitors will not see this image until its destination is published.</small>}
        </fieldset>
        <div className="gallery-card-actions">
          <button className={saving ? 'admin-primary is-saving' : 'admin-primary'} type="submit" disabled={saving || removing || cleanupPending}>{saving ? 'Saving…' : 'Save changes'}</button>
          {item.is_published && !cleanupPending && <button className="admin-secondary" type="button" disabled={saving || removing} onClick={() => onUnpublish(item)}>Unpublish</button>}
          <button className="admin-secondary gallery-remove-record" type="button" disabled={saving || removing || cleanupPending} onClick={() => onRemove(item, 'remove_record')}><Trash2 size={14} />{removing === 'record' ? 'Removing…' : 'Remove from Gallery'}</button>
          <button className="gallery-delete-asset" type="button" disabled={saving || removing} onClick={() => onRemove(item, 'delete_asset')}>{removing === 'asset' ? 'Deleting…' : cleanupPending ? 'Retry permanent cleanup' : 'Delete permanently'}</button>
        </div>
      </form>
    </article>
  )
}

function MediaPage() {
  const [images, setImages] = useState([])
  const [destinations, setDestinations] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [filter, setFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [uploadLabel, setUploadLabel] = useState('')
  const [savingId, setSavingId] = useState('')
  const [removing, setRemoving] = useState(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [orphans, setOrphans] = useState([])
  const [orphanCleanupJobs, setOrphanCleanupJobs] = useState([])
  const [cleaningOrphan, setCleaningOrphan] = useState('')

  const reload = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const [gallery, destinationRows, cleanupJobs] = await Promise.all([
        fetchAdminGalleryImages(),
        fetchGalleryDestinations(),
        fetchPendingGalleryOrphanCleanupJobs(),
      ])
      setImages(gallery)
      setDestinations(destinationRows)
      setOrphanCleanupJobs(cleanupJobs)
    } catch (loadFailure) {
      setLoadError(galleryImageErrorMessage(loadFailure))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => { void reload() }, 0)
    return () => window.clearTimeout(timer)
  }, [reload])

  async function upload(event) {
    const files = [...(event.target.files || [])]
    event.target.value = ''
    if (!files.length) return
    setUploading(true)
    setError('')
    setMessage('')
    let nextSortOrder = images.length
    for (const file of files) {
      setUploadLabel(file.name)
      setUploadProgress(0)
      let uploaded
      try {
        uploaded = await uploadGalleryImage(file, setUploadProgress)
        const title = file.name.replace(/\.[^.]+$/, '').slice(0, 120)
        const record = await createGalleryImage(uploaded, {
          title,
          caption: '',
          alt_text: title || 'Travel gallery image',
          destination_id: null,
          is_published: false,
          sort_order: nextSortOrder,
        })
        nextSortOrder += 1
        setImages((current) => [...current, record].sort((a, b) => a.sort_order - b.sort_order || b.created_at.localeCompare(a.created_at)))
        setMessage(`${file.name} uploaded as a draft. Add details and publish when ready.`)
      } catch (uploadFailure) {
        setError(`${file.name}: ${galleryImageErrorMessage(uploadFailure)}`)
        const orphan = uploaded || uploadFailure.orphanedImage
        if (orphan && !orphans.some((item) => item.cloudinary_public_id === orphan.cloudinary_public_id)) {
          setOrphans((current) => [...current, orphan])
        }
      }
    }
    setUploading(false)
    setUploadLabel('')
  }

  async function save(id, draft) {
    setSavingId(id)
    setError('')
    setMessage('')
    try {
      const updated = await updateGalleryImage(id, draft)
      setImages((current) => current.map((item) => item.id === id ? updated : item)
        .sort((a, b) => a.sort_order - b.sort_order || b.created_at.localeCompare(a.created_at)))
      setMessage('Gallery image details saved.')
    } catch (saveError) {
      setError(galleryImageErrorMessage(saveError))
    } finally {
      setSavingId('')
    }
  }

  async function unpublish(item) {
    setSavingId(item.id)
    setError('')
    setMessage('')
    try {
      const updated = await updateGalleryImage(item.id, { ...item, is_published: false })
      setImages((current) => current.map((entry) => entry.id === item.id ? updated : entry))
      setMessage('Gallery image unpublished. Its Cloudinary asset remains stored.')
    } catch (unpublishError) {
      setError(galleryImageErrorMessage(unpublishError))
    } finally {
      setSavingId('')
    }
  }

  async function remove(item, action) {
    const permanentlyDelete = action === 'delete_asset'
    const confirmation = permanentlyDelete
      ? 'Delete this Gallery image and permanently remove its Cloudinary asset? The image will be unpublished first. If Cloudinary cleanup fails, the image reference will be retained for retry.'
      : 'Remove this image from the Gallery? Its Cloudinary asset will remain stored, so this does not reclaim Cloudinary storage.'
    if (!window.confirm(confirmation)) return
    setRemoving({ id: item.id, type: permanentlyDelete ? 'asset' : 'record' })
    setError('')
    setMessage('')
    try {
      const result = await removeGalleryImage(item.id, action)
      setImages((current) => current.filter((entry) => entry.id !== item.id))
      setMessage(permanentlyDelete
        ? result.already_missing
          ? 'Gallery record removed. The Cloudinary asset was already absent; cleanup is complete.'
          : `Gallery record and Cloudinary asset deleted${result.cdn_invalidation_requested ? '; CDN invalidation requested.' : '.'}`
        : 'Removed from Gallery. The Cloudinary asset remains stored; this does not reclaim Cloudinary storage.')
    } catch (removeError) {
      setError(galleryImageErrorMessage(removeError))
      if (removeError?.recordRemoved) {
        setImages((current) => current.filter((entry) => entry.id !== item.id))
      } else if (permanentlyDelete && removeError?.cleanupStatus) {
        setImages((current) => current.map((entry) => entry.id === item.id
          ? {
            ...entry,
            deletion_status: removeError.cleanupStatus,
            cleanup_error: removeError.cleanupError || removeError.message,
            is_published: false,
          }
          : entry))
      }
    } finally {
      setRemoving(null)
    }
  }

  async function cleanOrphan(image) {
    if (!window.confirm('Permanently delete this verified, unreferenced Cloudinary upload?')) return
    setCleaningOrphan(image.cloudinary_public_id)
    setError('')
    try {
      await removeOrphanedGalleryImage(image)
      setOrphans((current) => current.filter((item) => item.cloudinary_public_id !== image.cloudinary_public_id))
      setOrphanCleanupJobs((current) => current.filter((item) => item.cloudinary_public_id !== image.cloudinary_public_id))
      setMessage('Orphaned Cloudinary upload cleaned up.')
    } catch (cleanupError) {
      setError(galleryImageErrorMessage(cleanupError))
      void reload()
    } finally {
      setCleaningOrphan('')
    }
  }

  const visibleImages = images.filter((item) => {
    const matchesText = !filter || [item.title, item.caption, item.alt_text]
      .some((value) => value?.toLowerCase().includes(filter.toLowerCase()))
    const matchesStatus = statusFilter === 'all'
      || (statusFilter === 'published' && item.is_published)
      || (statusFilter === 'draft' && !item.is_published)
    return matchesText && matchesStatus
  })
  const visibleOrphans = orphans.filter((orphan) => !orphanCleanupJobs
    .some((job) => job.cloudinary_public_id === orphan.cloudinary_public_id))

  return (
    <>
      <PageHeader title="Media library" subtitle="Manage published and draft images shown in the public Gallery." action={<label className="admin-primary file-action"><Upload size={16} />Upload images<input type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={uploading} onChange={upload} /></label>} />
      {error && <div className="form-error" role="alert"><AlertCircle size={16} />{error}</div>}
      {message && <div className="gallery-success" role="status"><Check size={16} />{message}</div>}
      {uploading && <div className="gallery-upload-progress" role="status"><div><span>Uploading {uploadLabel}</span><strong>{uploadProgress}%</strong></div><progress max="100" value={uploadProgress} /></div>}
      {visibleOrphans.map((orphan) => <div className="gallery-orphan-notice" key={orphan.cloudinary_public_id}><span>An upload succeeded but its Gallery record was not saved.</span><button type="button" disabled={cleaningOrphan === orphan.cloudinary_public_id} onClick={() => cleanOrphan(orphan)}>{cleaningOrphan === orphan.cloudinary_public_id ? 'Cleaning…' : 'Clean up orphan'}</button></div>)}
      {orphanCleanupJobs.map((job) => <div className="gallery-orphan-notice" key={job.cloudinary_public_id}>
        <span><strong>{job.cleanup_status === 'cleanup_failed' ? 'Orphan cleanup failed.' : 'Orphan cleanup is pending.'}</strong> {job.cleanup_error || 'Retry is safe; the verified upload is retained until cleanup is confirmed.'}</span>
        <button type="button" disabled={cleaningOrphan === job.cloudinary_public_id} onClick={() => cleanOrphan(job)}>{cleaningOrphan === job.cloudinary_public_id ? 'Retrying…' : 'Retry cleanup'}</button>
      </div>)}
      {loadError && <div className="form-error" role="alert"><AlertCircle size={16} />{loadError}<button className="admin-secondary" type="button" onClick={() => void reload()}>Retry</button></div>}
      <div className="media-toolbar">
        <div className="table-search"><Search size={16} /><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Search title, caption or alt text…" /></div>
        <label className="gallery-status-filter">Show<select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}><option value="all">All images</option><option value="published">Published</option><option value="draft">Drafts</option></select></label>
        <span>{images.length} saved image{images.length === 1 ? '' : 's'}</span>
      </div>
      {loading ? <div className="empty-state" role="status">Loading Gallery images…</div>
        : visibleImages.length ? <div className="media-grid">{visibleImages.map((item) => <GalleryImageCard key={`${item.id}-${item.updated_at}`} item={item} destinations={destinations} saving={savingId === item.id} removing={removing?.id === item.id ? removing.type : false} onSave={save} onUnpublish={unpublish} onRemove={remove} />)}</div>
          : <div className="empty-state"><Image size={30} /><h3>{images.length ? 'No matching images' : 'Your Gallery is empty'}</h3><p>{images.length ? 'Try another search or filter.' : 'Upload images to create persistent Gallery content. New uploads stay unpublished until you publish them.'}</p></div>}
    </>
  )
}

const EMPTY_HERO_MEDIA = {
  media_type: 'image',
  video_cloudinary_public_id: null,
  video_secure_url: null,
  poster_cloudinary_public_id: null,
  poster_secure_url: null,
  mobile_video_enabled: true,
  is_published: false,
}

function HeroMediaSettings() {
  const [media, setMedia] = useState(EMPTY_HERO_MEDIA)
  const [savedMedia, setSavedMedia] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [uploadingVideo, setUploadingVideo] = useState(false)
  const [uploadingPoster, setUploadingPoster] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [saving, setSaving] = useState(false)
  const [cleaningUp, setCleaningUp] = useState(false)
  const [cleanupPendingIds, setCleanupPendingIds] = useState([])
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const loadMedia = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const current = await fetchAdminHeroMedia()
      const initial = current || EMPTY_HERO_MEDIA
      setSavedMedia(current)
      setMedia(initial)
    } catch (loadFailure) {
      setLoadError(heroMediaErrorMessage(loadFailure))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadMedia() }, 0)
    return () => window.clearTimeout(timer)
  }, [loadMedia])

  async function uploadVideo(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setUploadingVideo(true)
    setUploadProgress(0)
    setMessage('')
    setError('')
    try {
      const uploaded = await uploadHeroVideo(file, setUploadProgress)
      setMedia((current) => ({ ...current, ...uploaded }))
      setMessage('Video uploaded and verified. Save and publish to activate it.')
    } catch (uploadError) {
      setError(heroMediaErrorMessage(uploadError))
    } finally {
      setUploadingVideo(false)
    }
  }

  async function uploadPoster(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setUploadingPoster(true)
    setMessage('')
    setError('')
    try {
      const uploaded = await uploadPackageImage(file)
      setMedia((current) => ({
        ...current,
        poster_cloudinary_public_id: uploaded.cloudinary_public_id,
        poster_secure_url: uploaded.secure_url,
      }))
      setMessage('Fallback poster uploaded. Save and publish to use it.')
    } catch (uploadError) {
      setError(packageImageErrorMessage(uploadError))
    } finally {
      setUploadingPoster(false)
    }
  }

  async function save(event) {
    event.preventDefault()
    setSaving(true)
    setMessage('')
    setError('')
    const previousVideoId = savedMedia?.video_cloudinary_public_id
    try {
      const saved = await saveHeroMedia(media)
      setMedia(saved)
      setSavedMedia(saved)
      if (!saved.is_published) {
        setMessage('Hero media unpublished. The homepage will use its built-in fallback image.')
        return
      }

      const replacingVideo = saved.media_type === 'video' && previousVideoId
        && previousVideoId !== saved.video_cloudinary_public_id
      if (replacingVideo) {
        setCleanupPendingIds((current) => [...new Set([...current, previousVideoId])])
      }

      let published
      try {
        published = await fetchPublishedHeroMedia()
      } catch (confirmationError) {
        setMessage(`Settings saved, but the public configuration could not be confirmed. The previous video was retained. ${heroMediaErrorMessage(confirmationError)}`)
        return
      }
      if (!published
        || published.media_type !== saved.media_type
        || published.video_cloudinary_public_id !== saved.video_cloudinary_public_id
        || published.poster_cloudinary_public_id !== saved.poster_cloudinary_public_id) {
        setMessage('Settings saved, but the published configuration could not be confirmed. The previous video was retained.')
        return
      }

      if (replacingVideo) {
        try {
          await retireHeroVideo(previousVideoId)
          setCleanupPendingIds((current) => current.filter((id) => id !== previousVideoId))
          setMessage('New hero video published and verified. The previous video was safely retired.')
        } catch (cleanupError) {
          setMessage(`New hero video published and verified. The previous video was retained because cleanup failed: ${heroMediaErrorMessage(cleanupError)}`)
        }
      } else {
        setMessage('Hero media saved and published.')
      }
    } catch (saveError) {
      setError(heroMediaErrorMessage(saveError))
    } finally {
      setSaving(false)
    }
  }

  async function retryCleanup() {
    if (!cleanupPendingIds.length || !savedMedia?.is_published) return
    setCleaningUp(true)
    setError('')
    try {
      const published = await fetchPublishedHeroMedia()
      if (!published
        || published.media_type !== savedMedia.media_type
        || published.video_cloudinary_public_id !== savedMedia.video_cloudinary_public_id
        || published.poster_cloudinary_public_id !== savedMedia.poster_cloudinary_public_id) {
        throw new Error('The active public hero configuration did not match. Videos were not deleted.')
      }

      const retained = []
      for (const publicId of cleanupPendingIds) {
        try {
          await retireHeroVideo(publicId)
        } catch (cleanupError) {
          retained.push(publicId)
          setError(heroMediaErrorMessage(cleanupError))
        }
      }
      setCleanupPendingIds(retained)
      setMessage(retained.length
        ? `${retained.length} previous video${retained.length === 1 ? '' : 's'} remain in Cloudinary; they were not deleted.`
        : 'Previous hero videos were safely retired.')
    } catch (cleanupError) {
      setError(heroMediaErrorMessage(cleanupError))
    } finally {
      setCleaningUp(false)
    }
  }

  const validForSave = Boolean(media.poster_cloudinary_public_id && media.poster_secure_url)
    && (media.media_type === 'image' || Boolean(media.video_cloudinary_public_id && media.video_secure_url))

  return (
    <section className="admin-panel hero-media-panel">
      <div className="panel-heading">
        <div><span>HOMEPAGE</span><h2>Hero media</h2></div>
        <strong className={`status ${media.is_published ? 'published' : ''}`}>{media.is_published ? 'Published' : 'Unpublished'}</strong>
      </div>
      {loading ? <div className="empty-state" role="status"><p>Loading hero media…</p></div>
        : loadError ? <div className="hero-media-body"><div className="form-error" role="alert"><AlertCircle size={16} />{loadError}</div><button type="button" className="admin-secondary" onClick={() => void loadMedia()}>Try again</button></div>
          : <form className="hero-media-body" onSubmit={save}>
            {error && <div className="form-error" role="alert"><AlertCircle size={16} />{error}</div>}
            {message && <div className="saved-indicator hero-media-notice" role="status"><Check size={15} />{message}</div>}
            {cleanupPendingIds.length > 0 && <div className="hero-cleanup-pending">
              <small>{cleanupPendingIds.length} replaced video{cleanupPendingIds.length === 1 ? '' : 's'} still need safe cleanup.</small>
              <button type="button" className="admin-secondary" onClick={() => void retryCleanup()} disabled={saving || cleaningUp}>
                {cleaningUp ? 'Checking references…' : 'Retry cleanup'}
              </button>
            </div>}
            <div className="hero-media-grid">
              <div className="hero-media-controls">
                <Field label="Background type">
                  <select value={media.media_type} onChange={(event) => setMedia((current) => ({ ...current, media_type: event.target.value }))}>
                    <option value="image">Static image</option>
                    <option value="video">Video</option>
                  </select>
                </Field>
                <div className="hero-media-upload">
                  <div><strong>Hero video</strong><small>MP4 · max 100 MB · max 30 seconds · 640×360 to 1920×1080</small></div>
                  <label className="admin-primary file-action"><Upload size={15} />{uploadingVideo ? 'Uploading…' : media.video_cloudinary_public_id ? 'Replace video' : 'Upload video'}<input type="file" accept="video/mp4,.mp4" disabled={uploadingVideo || saving} onChange={uploadVideo} /></label>
                  {uploadingVideo && <div className="hero-upload-progress" role="status"><progress max="100" value={uploadProgress} /><span>{uploadProgress}%</span></div>}
                  {media.video_secure_url && <small className="hero-media-reference">Video uploaded and verified</small>}
                </div>
                <div className="hero-media-upload">
                  <div><strong>Fallback poster image</strong><small>JPG, PNG or WebP · max 5 MB</small></div>
                  <label className="admin-secondary file-action"><Upload size={15} />{uploadingPoster ? 'Uploading…' : media.poster_secure_url ? 'Replace poster' : 'Upload poster'}<input type="file" accept="image/jpeg,image/png,image/webp" disabled={uploadingPoster || saving} onChange={uploadPoster} /></label>
                  {media.poster_secure_url && <small className="hero-media-reference">Poster image selected</small>}
                </div>
                <label className="check-row"><input type="checkbox" checked={media.mobile_video_enabled} onChange={(event) => setMedia((current) => ({ ...current, mobile_video_enabled: event.target.checked }))} /><span><strong><Smartphone size={14} /> Allow video on mobile</strong><small>When disabled, the poster image is shown on mobile.</small></span></label>
                <label className="check-row"><input type="checkbox" checked={media.is_published} onChange={(event) => setMedia((current) => ({ ...current, is_published: event.target.checked }))} /><span><strong>Publish this hero media</strong><small>Unpublishing restores the built-in homepage fallback image.</small></span></label>
              </div>
              <div className="hero-media-preview-wrap">
                <span>PREVIEW</span>
                <div className="hero-media-preview">
                  {media.media_type === 'video' && media.video_secure_url
                    ? <video key={media.video_secure_url} src={media.video_secure_url} poster={media.poster_secure_url || DEFAULT_HERO_IMAGE_URL} controls muted playsInline />
                    : media.poster_secure_url
                      ? <img src={media.poster_secure_url} alt="Hero background preview" />
                      : <img src={DEFAULT_HERO_IMAGE_URL} alt="Built-in hero image preview" />}
                  {media.media_type === 'video' && media.video_secure_url && <span><Video size={14} />Video preview</span>}
                </div>
              </div>
            </div>
            <div className="hero-media-actions">
              <small>New uploads are retained if publishing fails so you can retry safely. Replaced videos are retired only after the new public setting is confirmed.</small>
              <button type="submit" className="admin-primary" disabled={saving || uploadingVideo || uploadingPoster || !validForSave}>
                <Check size={16} />{saving ? 'Saving…' : media.is_published ? 'Save and publish' : 'Save changes'}
              </button>
            </div>
          </form>}
    </section>
  )
}

function SettingsPage() {
  const setSettingsDirty = useContext(SettingsDirtyContext)
  const [form, setForm] = useState(DEFAULT_COMPANY_SETTINGS)
  const [savedForm, setSavedForm] = useState(DEFAULT_COMPANY_SETTINGS)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [saved, setSaved] = useState(false)
  const savingRef = useRef(false)
  const dirty = !loading && !loadError && JSON.stringify(form) !== JSON.stringify(savedForm)

  useEffect(() => {
    let active = true
    fetchCompanySettings()
      .then((settings) => {
        if (!active) return
        setForm(settings)
        setSavedForm(settings)
      })
      .catch((error) => {
        if (active) setLoadError(companySettingsErrorMessage(error))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [loadAttempt])

  useEffect(() => {
    setSettingsDirty(dirty)
    return () => setSettingsDirty(false)
  }, [dirty, setSettingsDirty])

  useEffect(() => {
    if (!dirty) return undefined
    const warnBeforeUnload = (event) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warnBeforeUnload)
    return () => window.removeEventListener('beforeunload', warnBeforeUnload)
  }, [dirty])

  function updateField(field, value) {
    setForm((current) => ({ ...current, [field]: value }))
    setFieldErrors((current) => ({ ...current, [field]: '' }))
    setSaveError('')
    setSaved(false)
  }

  async function save(event) {
    event.preventDefault()
    if (savingRef.current || !dirty) return
    savingRef.current = true
    setSaving(true)
    setSaveError('')
    setFieldErrors({})
    setSaved(false)
    try {
      const settings = await saveCompanySettings(form)
      setForm(settings)
      setSavedForm(settings)
      setSaved(true)
    } catch (error) {
      if (error instanceof CompanySettingsValidationError) {
        setFieldErrors(error.fieldErrors)
        setSaveError('Please correct the highlighted fields.')
      } else {
        setSaveError(companySettingsErrorMessage(error))
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <><PageHeader title="Settings" subtitle="Manage company details and homepage media." action={saved
      ? <span className="saved-indicator"><Check size={15} />Saved to Supabase</span>
      : dirty ? <span className="settings-unsaved">Unsaved changes</span> : null} />
      {loading ? <div className="empty-state" role="status"><p>Loading company settings…</p></div>
        : loadError ? <div className="settings-load-error"><div className="form-error" role="alert"><AlertCircle size={16} />{loadError}</div><button type="button" className="admin-secondary" onClick={() => { setLoading(true); setLoadError(''); setLoadAttempt((attempt) => attempt + 1) }}>Try again</button></div>
          : <form className="settings-layout" noValidate onSubmit={save}>
            {saveError && <div className="form-error settings-form-message" role="alert"><AlertCircle size={16} />{saveError}</div>}
            <section className="admin-panel">
              <div className="panel-heading"><div><span>BRAND</span><h2>Company profile</h2></div></div>
              <div className="settings-logo"><img src="/assets/tramper-logo.png" alt="TRAMPER logo" /><div><strong>Official TRAMPER logo</strong><p>The approved company logo is managed separately.</p></div></div>
              <div className="form-grid">
                <Field label="Company name" error={fieldErrors.companyName}><input autoComplete="organization" maxLength={120} required value={form.companyName} onChange={(event) => updateField('companyName', event.target.value)} /></Field>
                <Field label="Contact email" error={fieldErrors.contactEmail}><input type="email" autoComplete="email" maxLength={254} value={form.contactEmail} onChange={(event) => updateField('contactEmail', event.target.value)} /></Field>
                <Field label="Contact phone number" error={fieldErrors.contactPhone}><input type="tel" autoComplete="tel" inputMode="tel" value={form.contactPhone} onChange={(event) => updateField('contactPhone', event.target.value)} /></Field>
                <Field label="WhatsApp number" error={fieldErrors.whatsappNumber}><input type="tel" inputMode="tel" value={form.whatsappNumber} onChange={(event) => updateField('whatsappNumber', event.target.value)} /></Field>
                <Field label="Office address" className="span-2" error={fieldErrors.officeAddress}><textarea rows="3" maxLength={500} autoComplete="street-address" value={form.officeAddress} onChange={(event) => updateField('officeAddress', event.target.value)} /></Field>
              </div>
            </section>
            <section className="admin-panel">
              <div className="panel-heading"><div><span>SOCIAL</span><h2>Social media</h2></div></div>
              <div className="form-grid">
                <Field label="Instagram URL" error={fieldErrors.instagramUrl}><input type="url" inputMode="url" value={form.instagramUrl} onChange={(event) => updateField('instagramUrl', event.target.value)} /></Field>
                <Field label="Facebook URL" error={fieldErrors.facebookUrl}><input type="url" inputMode="url" value={form.facebookUrl} onChange={(event) => updateField('facebookUrl', event.target.value)} /></Field>
                <Field label="YouTube URL" className="span-2" error={fieldErrors.youtubeUrl}><input type="url" inputMode="url" value={form.youtubeUrl} onChange={(event) => updateField('youtubeUrl', event.target.value)} /></Field>
              </div>
            </section>
            <div className="settings-actions"><button type="submit" className={saving ? 'admin-primary is-saving' : 'admin-primary'} disabled={saving}><Check size={16} />{saving ? 'Saving…' : 'Save settings'}</button></div>
          </form>}
      <HeroMediaSettings />
    </>
  )
}

function AdminNotFound() {
  return <div className="admin-not-found"><span>404</span><h1>Admin page not found</h1><p>This dashboard route does not exist.</p><Link className="admin-primary" to="/admin/dashboard"><ArrowLeft size={16} />Back to dashboard</Link></div>
}

export default function AdminApp() {
  return (
    <AdminAuthProvider>
      <Routes>
        <Route path="login" element={<AdminLogin />} />
        <Route path="*" element={<RequireAdmin><AdminLayout><Routes><Route path="dashboard" element={<Dashboard />} /><Route path="packages" element={<PackagesPage />} /><Route path="packages/new" element={<PackageForm />} /><Route path="packages/:id/edit" element={<PackageForm />} /><Route path="destinations" element={<DestinationsPage />} /><Route path="media" element={<MediaPage />} /><Route path="settings" element={<SettingsPage />} /><Route path="*" element={<AdminNotFound />} /></Routes></AdminLayout></RequireAdmin>} />
      </Routes>
    </AdminAuthProvider>
  )
}
