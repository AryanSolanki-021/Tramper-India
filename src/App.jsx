import { createContext, lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  BedDouble,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Compass,
  CirclePlay,
  Download,
  HeartHandshake,
  Mail,
  MapPin,
  MessageCircle,
  Minus,
  Menu,
  Moon,
  Pause,
  Phone,
  Play,
  Route as RouteIcon,
  Search,
  Share2,
  ShieldCheck,
  Sparkles,
  Star,
  Sun,
  TrainFront,
  Utensils,
  X,
} from 'lucide-react'
import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import { useGSAP } from '@gsap/react'
import { Swiper, SwiperSlide } from 'swiper/react'
import { Keyboard, Navigation, Pagination, A11y } from 'swiper/modules'
import 'swiper/css'
import 'swiper/css/navigation'
import 'swiper/css/pagination'
import {
  BrowserRouter,
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom'
import { company, navItems } from './data/company'
import { destinations as destinationImageFallbacks } from './data/destinations'
import { packages as packageImageFallbacks } from './data/packages'
import horizontalLogo from './assets/tramper-logo-horizontal.png'
import GoogleReviewsSection from './components/GoogleReviewsSection'
import { parseDescriptionLines, parseTextEntries } from './services/packageDetails'
import {
  formatDepartureDate,
  getEffectiveDeparturePrice,
} from './services/packageDepartures'
import DepartureCalendar from './components/DepartureCalendar'
import {
  getDestinationBySlug,
  getFeaturedPackages,
  getPackageBySlug,
  getPackagesByDestination,
  getPublishedDestinations,
  getPublishedPackages,
  getTrendingPackages,
  searchPublicTravel,
} from './services/publicTravelService'
import {
  DEFAULT_HERO_IMAGE_URL,
  defaultHeroMedia,
  fetchPublishedHeroMedia,
} from './services/heroMediaService'
import {
  buildTelephoneHref,
  buildWhatsAppUrl,
  isSafeHttpsUrl,
} from './services/companySettingsService'
import { usePublicCompanySettings } from './hooks/usePublicCompanySettings'
import { usePublicGalleryImages } from './hooks/usePublicGalleryImages'
import { optimizeCloudinaryUrl, optimizeCloudinaryVideoUrl } from './lib/cloudinary'
import { PublicCompanySettingsProvider } from './providers/PublicCompanySettingsProvider'
import EnquiryForm from './components/EnquiryForm'
import './App.css'

gsap.registerPlugin(ScrollTrigger)

const AdminApp = lazy(() => import('./admin/AdminApp'))
const currentYear = new Date().getFullYear()
const THEME_STORAGE_KEY = 'tramper-theme'
const PackageActionContext = createContext(null)

function updatePageMetadata({ title, description, image, url }) {
  document.title = title
  const metadata = [
    ['name', 'description', description],
    ['property', 'og:title', title],
    ['property', 'og:description', description],
    ['property', 'og:image', new URL(image, window.location.origin).href],
    ['property', 'og:url', url],
    ['property', 'og:type', 'website'],
  ]
  metadata.forEach(([attribute, name, content]) => {
    let tag = document.head.querySelector(`meta[${attribute}="${name}"]`)
    if (!tag) {
      tag = document.createElement('meta')
      tag.setAttribute(attribute, name)
      document.head.appendChild(tag)
    }
    tag.setAttribute('content', content)
  })
}

function PageMetadata() {
  const location = useLocation()
  useEffect(() => {
    const path = location.pathname
    const isFixedDepartures = path === '/packages' && new URLSearchParams(location.search).get('type') === 'fixed'
    let page = {
      title: 'TRAMPER India | Go Somewhere New',
      description: 'Discover extraordinary destinations, thoughtful travel packages and upcoming group departures with TRAMPER India.',
      image: DEFAULT_HERO_IMAGE_URL,
    }
    if (path === '/') {
      page = {
        title: 'TRAMPER India | Go Somewhere New',
        description: 'Discover extraordinary destinations, unforgettable journeys and adventures worth remembering with TRAMPER India.',
        image: DEFAULT_HERO_IMAGE_URL,
      }
    } else if (path === '/packages') {
      page = isFixedDepartures
        ? { title: 'Fixed Departures | TRAMPER India', description: 'Explore upcoming fixed-departure group trips across India with dates and package rates.', image: DEFAULT_HERO_IMAGE_URL }
        : { title: 'Travel Packages | TRAMPER India', description: 'Explore thoughtfully selected travel packages across India with TRAMPER India.', image: DEFAULT_HERO_IMAGE_URL }
    } else if (path === '/destinations' || path.startsWith('/destinations/')) {
      page = { title: 'Destinations | TRAMPER India', description: 'Explore destinations selected for landscapes, culture and unforgettable journeys.', image: DEFAULT_HERO_IMAGE_URL }
    } else if (path === '/gallery') {
      page = { title: 'Travel Gallery | TRAMPER India', description: 'Explore travel moments and journeys from the TRAMPER India community.', image: DEFAULT_HERO_IMAGE_URL }
    } else if (path === '/contact') {
      page = { title: 'Contact TRAMPER India', description: 'Get in touch with TRAMPER India to plan your next journey or ask about a travel package.', image: DEFAULT_HERO_IMAGE_URL }
    } else if (path.startsWith('/packages/')) {
      page = { title: 'Travel Package | TRAMPER India', description: 'Explore package details, itinerary, stays and departure dates with TRAMPER India.', image: DEFAULT_HERO_IMAGE_URL }
    }
    updatePageMetadata({ ...page, url: new URL(`${path}${location.search}`, window.location.origin).href })
  }, [location.pathname, location.search])
  return null
}

function getInitialTheme() {
  if (typeof document !== 'undefined') {
    const current = document.documentElement.getAttribute('data-theme')
    if (current === 'dark' || current === 'light') return current
  }
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (stored === 'dark' || stored === 'light') return stored
  } catch {
    // Ignore storage access errors.
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

function useTheme() {
  const [theme, setTheme] = useState(getInitialTheme)

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  function toggleTheme() {
    setTheme((current) => {
      const next = current === 'dark' ? 'light' : 'dark'
      document.documentElement.setAttribute('data-theme', next)
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next)
      } catch {
        // Ignore storage access errors.
      }
      return next
    })
  }

  return { theme, toggleTheme }
}

// Update these values to match your live Google Business Profile / Featurable summary.
const HERO_REVIEWS_SUMMARY = {
  rating: '4.9',
  reviewCount: '729',
}

function GoogleRatingBadge() {
  return (
    <Link
      className="hero-reviews-badge"
      to="/#reviews"
      aria-label={`Rated ${HERO_REVIEWS_SUMMARY.rating} out of 5 from ${HERO_REVIEWS_SUMMARY.reviewCount} Google reviews — read reviews`}
    >
      <span className="hero-reviews-stars" aria-hidden="true">
        {Array.from({ length: 5 }, (_, index) => (
          <Star key={index} size={16} fill="currentColor" strokeWidth={0} />
        ))}
      </span>
      <strong>{HERO_REVIEWS_SUMMARY.rating}</strong>
      <span className="hero-reviews-divider" aria-hidden="true">·</span>
      <span>{HERO_REVIEWS_SUMMARY.reviewCount} Google reviews</span>
    </Link>
  )
}

function Logo() {
  return (
    <Link className="logo" to="/" aria-label="TRAMPER India home">
      <img className="logo-image" src="/assets/tramper-logo.png" alt="TRAMPER India — Go Somewhere New" width="500" height="500" loading="lazy" decoding="async" />
    </Link>
  )
}

function NavbarLogo() {
  return (
    <Link
      className="navbar-logo"
      to="/"
      aria-label="TRAMPER India — Go Somewhere New"
    >
      <img className="navbar-logo-image" src={horizontalLogo} alt="TRAMPER India — Go Somewhere New" width="384" height="128" decoding="async" />
    </Link>
  )
}

function MobileActionBar({ packageAction }) {
  const { settings } = usePublicCompanySettings()
  const location = useLocation()
  useEffect(() => {
    const isPublicPage = !location.pathname.startsWith('/admin')
    document.body.classList.toggle('has-mobile-action-bar', isPublicPage)
    return () => document.body.classList.remove('has-mobile-action-bar')
  }, [location.pathname])
  if (location.pathname.startsWith('/admin')) return null

  const phoneHref = buildTelephoneHref(settings.contactPhone)
  const baseWhatsAppUrl = buildWhatsAppUrl(settings.whatsappNumber)
  const message = packageAction
    ? `Hi, I'm interested in ${packageAction.name}.`
    : 'Hi, I would like to plan a trip with TRAMPER India.'
  const whatsappHref = baseWhatsAppUrl
    ? `${baseWhatsAppUrl}?text=${encodeURIComponent(message)}`
    : ''
  const enquiryState = packageAction
    ? {
        enquiry: {
          source: 'package_detail',
          packageId: packageAction.id,
          packageSlug: packageAction.slug,
        },
      }
    : undefined
  const rate = packageAction?.startingPrice && packageAction.startingPrice !== 'Call for price'
    ? packageAction.startingPrice
    : 'Call for price'

  return (
    <nav className="mobile-action-bar" aria-label="Quick contact actions">
      {packageAction && <div className="mobile-action-rate"><span>{packageAction.name}</span><strong>{rate}</strong></div>}
      {phoneHref
        ? <a className="mobile-action-button mobile-action-call" href={phoneHref}><Phone size={17} aria-hidden="true" />Call</a>
        : <Link className="mobile-action-button mobile-action-call" to="/contact"><Phone size={17} aria-hidden="true" />Call</Link>}
      {whatsappHref
        ? <a className="mobile-action-button mobile-action-whatsapp" href={whatsappHref} target="_blank" rel="noopener noreferrer"><MessageCircle size={17} aria-hidden="true" />WhatsApp</a>
        : <Link className="mobile-action-button mobile-action-whatsapp" to="/contact"><MessageCircle size={17} aria-hidden="true" />WhatsApp</Link>}
      <Link className="mobile-action-button mobile-action-enquire" to="/contact" state={enquiryState}><ArrowRight size={17} aria-hidden="true" />Enquire</Link>
    </nav>
  )
}

function Header() {
  const { settings } = usePublicCompanySettings()
  const { theme, toggleTheme } = useTheme()
  const location = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [searchResult, setSearchResult] = useState({ query: '', items: [], loading: false, error: '' })
  const [scrolled, setScrolled] = useState(false)
  const menuButtonRef = useRef(null)
  const searchButtonRef = useRef(null)
  const navigate = useNavigate()

  useEffect(() => {
    const updateHeader = () => setScrolled(window.scrollY > 24)
    updateHeader()
    window.addEventListener('scroll', updateHeader, { passive: true })
    return () => window.removeEventListener('scroll', updateHeader)
  }, [])

  useEffect(() => {
    let active = true
    const normalizedQuery = query.trim()
    if (!normalizedQuery) return () => { active = false }

    const timer = window.setTimeout(async () => {
      setSearchResult({ query: normalizedQuery, items: [], loading: true, error: '' })
      try {
        const results = await searchPublicTravel(normalizedQuery)
        if (active) setSearchResult({ query: normalizedQuery, items: results, loading: false, error: '' })
      } catch {
        if (active) setSearchResult({
          query: normalizedQuery,
          items: [],
          loading: false,
          error: 'Search is temporarily unavailable.',
        })
      }
    }, 180)

    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [query])

  useEffect(() => {
    if (!menuOpen && !searchOpen) return undefined
    function closeOnEscape(event) {
      if (event.key !== 'Escape') return
      setMenuOpen(false)
      setSearchOpen(false)
      if (menuOpen) menuButtonRef.current?.focus()
      else searchButtonRef.current?.focus()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [menuOpen, searchOpen])

  const normalizedSearch = query.trim()
  const currentSearch = searchResult.query === normalizedSearch
  const suggestions = currentSearch ? searchResult.items : []
  const searchLoading = Boolean(normalizedSearch) && (!currentSearch || searchResult.loading)
  const searchError = currentSearch ? searchResult.error : ''
  const whatsappUrl = buildWhatsAppUrl(settings.whatsappNumber)

  function submitSearch(event) {
    event.preventDefault()
    navigate(`/packages${query.trim() ? `?search=${encodeURIComponent(query.trim())}` : ''}`)
    setMenuOpen(false)
    setSearchOpen(false)
  }

  return (
    <header className={scrolled ? 'site-header is-scrolled' : 'site-header'}>
      <div className="header-inner container">
        <NavbarLogo />
        <nav id="public-main-nav" className={menuOpen ? 'main-nav is-open' : 'main-nav'} aria-label="Main navigation">
          {navItems.map((item) => (
            <NavLink
              key={item.href}
              to={item.href}
              end={item.href === '/'}
              className={({ isActive }) => {
                if (item.href.includes('?type=fixed')) {
                  return isActive && new URLSearchParams(location.search).get('type') === 'fixed' ? 'active' : undefined
                }
                return isActive ? 'active' : undefined
              }}
              onClick={() => setMenuOpen(false)}
            >
              {item.label}
            </NavLink>
          ))}
          <Link className="mobile-enquire" to="/contact" state={{ enquiry: { source: 'header' } }} onClick={() => setMenuOpen(false)}>
            Enquire now
          </Link>
        </nav>
        <div className="header-actions">
          <div id="public-search" className={searchOpen ? 'search-wrap is-open' : 'search-wrap'}>
            <form onSubmit={submitSearch} role="search">
              <Search size={17} aria-hidden="true" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search journeys"
                aria-label="Search destinations and packages"
              />
            </form>
            {query.trim() && searchLoading && (
              <div className="search-suggestions search-empty" role="status">Searching published journeys…</div>
            )}
            {query.trim() && searchError && (
              <div className="search-suggestions search-empty" role="alert">{searchError}</div>
            )}
            {!searchLoading && !searchError && suggestions.length > 0 && (
              <div className="search-suggestions">
                {suggestions.map((item) => (
                  <Link key={`${item.type}-${item.id}`} to={item.href} onClick={() => { setSearchOpen(false); setQuery('') }}>
                    <span>{item.name}</span>
                    <small>{item.detail}</small>
                  </Link>
                ))}
              </div>
            )}
            {query.trim() && !searchLoading && !searchError && suggestions.length === 0 && (
              <div className="search-suggestions search-empty" role="status">
                No matching journeys found
              </div>
            )}
          </div>
          <button
            className="icon-button theme-toggle"
            type="button"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            aria-pressed={theme === 'dark'}
            title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
          >
            {theme === 'dark' ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
          </button>
          <button
            ref={searchButtonRef}
            className="icon-button mobile-search"
            type="button"
            aria-expanded={searchOpen}
            aria-controls="public-search"
            aria-label={searchOpen ? 'Close search' : 'Open search'}
            onClick={() => {
              setMenuOpen(false)
              setSearchOpen((value) => !value)
            }}
          >
            <Search size={20} />
          </button>
          {whatsappUrl && (
            <a
              className="icon-button whatsapp-button"
              href={whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="WhatsApp"
            >
              <svg
                aria-hidden="true"
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38a9.87 9.87 0 0 0 4.74 1.21h.01c5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2zm0 18.15h-.01a8.2 8.2 0 0 1-4.19-1.15l-.3-.18-3.12.82.83-3.04-.2-.31a8.2 8.2 0 0 1-1.26-4.38c0-4.54 3.7-8.24 8.25-8.24 2.2 0 4.27.86 5.82 2.42a8.18 8.18 0 0 1 2.41 5.83c0 4.54-3.7 8.23-8.23 8.23zm4.52-6.17c-.25-.12-1.47-.72-1.7-.81-.23-.08-.39-.12-.56.12-.17.25-.64.81-.79.97-.14.17-.29.19-.54.06-.25-.12-1.05-.39-2-1.23-.74-.66-1.24-1.47-1.38-1.72-.14-.25-.02-.38.11-.5.11-.11.25-.29.37-.43.12-.14.17-.25.25-.41.08-.17.04-.31-.02-.43-.06-.12-.56-1.34-.76-1.84-.2-.48-.41-.42-.56-.43h-.48c-.17 0-.43.06-.66.31-.23.25-.87.85-.87 2.07 0 1.22.89 2.4 1.01 2.57.12.17 1.75 2.67 4.23 3.74.59.26 1.05.41 1.41.52.59.19 1.13.16 1.56.1.48-.07 1.47-.6 1.68-1.18.21-.58.21-1.07.14-1.18-.06-.1-.23-.17-.48-.29z" />
              </svg>
            </a>
          )}
          <Link className="button button-small header-cta" to="/contact" state={{ enquiry: { source: 'header' } }}>Enquire now <ArrowRight size={16} /></Link>
          <button
            ref={menuButtonRef}
            className="icon-button menu-button"
            type="button"
            aria-expanded={menuOpen}
            aria-controls="public-main-nav"
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            onClick={() => {
              setSearchOpen(false)
              setMenuOpen((value) => !value)
            }}
          >
            {menuOpen ? <X size={23} /> : <Menu size={23} />}
          </button>
        </div>
      </div>
    </header>
  )
}

function SectionHeading({ eyebrow, title, copy }) {
  return (
    <div className="section-heading">
      {eyebrow && <span className="eyebrow">{eyebrow}</span>}
      <h2>{title}</h2>
      {copy && <p>{copy}</p>}
    </div>
  )
}

function Hero() {
  const heroRef = useRef(null)
  const videoRef = useRef(null)
  const [heroMedia, setHeroMedia] = useState(defaultHeroMedia)
  const [trendingPackages, setTrendingPackages] = useState([])
  const [activeTrendingIndex, setActiveTrendingIndex] = useState(0)
  const [trendingPaused, setTrendingPaused] = useState(false)
  const [displayPreferences, setDisplayPreferences] = useState(() => ({
    isMobile: window.matchMedia('(max-width: 680px)').matches,
    reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  }))
  const [failedVideoUrl, setFailedVideoUrl] = useState(null)

  useEffect(() => {
    let active = true
    fetchPublishedHeroMedia()
      .then((media) => {
        if (active && media) setHeroMedia(media)
      })
      .catch((error) => console.error('Unable to load published hero media.', error))
    getTrendingPackages()
      .then((pkgs) => {
        if (active) {
          setTrendingPackages(pkgs)
          setActiveTrendingIndex(0)
        }
      })
      .catch((error) => console.error('Unable to load trending packages.', error))
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (trendingPackages.length <= 1 || trendingPaused) return undefined
    const timer = window.setInterval(() => {
      setActiveTrendingIndex((index) => (index + 1) % trendingPackages.length)
    }, 3500)
    return () => window.clearInterval(timer)
  }, [trendingPackages.length, trendingPaused])

  const activeTrending = trendingPackages.length
    ? trendingPackages[activeTrendingIndex % trendingPackages.length]
    : null

  useEffect(() => {
    const mobileQuery = window.matchMedia('(max-width: 680px)')
    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    const updatePreferences = () => setDisplayPreferences({
      isMobile: mobileQuery.matches,
      reducedMotion: reducedMotionQuery.matches,
    })
    mobileQuery.addEventListener('change', updatePreferences)
    reducedMotionQuery.addEventListener('change', updatePreferences)
    return () => {
      mobileQuery.removeEventListener('change', updatePreferences)
      reducedMotionQuery.removeEventListener('change', updatePreferences)
    }
  }, [])

  const hasPublishedVideo = heroMedia.is_published === true
    && heroMedia.media_type === 'video'
    && Boolean(heroMedia.video_secure_url)
  const mobileVideoAllowed = !displayPreferences.isMobile || heroMedia.mobile_video_enabled === true
  const shouldPlayVideo = hasPublishedVideo
    && mobileVideoAllowed
    && !displayPreferences.reducedMotion
    && failedVideoUrl !== heroMedia.video_secure_url

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    if (!shouldPlayVideo) {
      video.pause()
      return
    }
    const playback = video.play()
    if (playback) playback.catch(() => setFailedVideoUrl(heroMedia.video_secure_url))
  }, [shouldPlayVideo, heroMedia.video_secure_url])

  useGSAP(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const tl = gsap.timeline({ defaults: { ease: 'power3.out' } })
    tl.from('.hero .eyebrow', { y: 18, opacity: 0, duration: 0.55 })
      .from('.hero h1', { y: 36, opacity: 0, duration: 0.75 }, '-=0.28')
      .from('.hero-content p', { y: 20, opacity: 0, duration: 0.55 }, '-=0.38')
      .from('.hero-actions', { y: 16, opacity: 0, duration: 0.55 }, '-=0.34')
      .from('.hero-meta-row', { y: 12, opacity: 0, duration: 0.45 }, '-=0.28')
      .from('.hero-scroll', { opacity: 0, duration: 0.5 }, '-=0.15')

    gsap.to('.hero-poster, .hero-video', {
      yPercent: 8,
      scale: 1.04,
      ease: 'none',
      scrollTrigger: { trigger: heroRef.current, start: 'top top', end: 'bottom top', scrub: true },
    })
  }, { scope: heroRef })

  return (
    <section className="hero" ref={heroRef}>
      <img className="hero-poster" src={optimizeCloudinaryUrl(heroMedia.poster_secure_url || DEFAULT_HERO_IMAGE_URL)} alt="" width="1920" height="1080" fetchPriority="high" decoding="async" />
      {hasPublishedVideo && <video
        ref={videoRef}
        className={shouldPlayVideo ? 'hero-video' : 'hero-video is-paused'}
        src={optimizeCloudinaryVideoUrl(heroMedia.video_secure_url)}
        autoPlay={shouldPlayVideo}
        muted
        loop
        playsInline
        preload="metadata"
        poster={optimizeCloudinaryUrl(heroMedia.poster_secure_url || DEFAULT_HERO_IMAGE_URL)}
        aria-hidden="true"
        onError={() => setFailedVideoUrl(heroMedia.video_secure_url)}
      />}
      <div className="hero-overlay" />
      <div className="hero-content container">
        <span className="eyebrow light">TRAMPER INDIA / CURATED JOURNEYS</span>
        <h1><span>Go</span> <span>Somewhere</span><br /><em>New.</em></h1>
        <p>Discover extraordinary destinations, unforgettable journeys and adventures worth remembering.</p>
        <div className="hero-actions">
          <Link className="button" to="/packages">Explore packages <ArrowRight size={17} /></Link>
          <Link className="button button-outline-light" to="/#about">About TRAMPER <ArrowRight size={17} /></Link>
        </div>
        <div className="hero-meta-row">
          <GoogleRatingBadge />
          {activeTrending && (
            <Link
              className="hero-trending-pill"
              to={`/packages/${activeTrending.slug}`}
              onMouseEnter={() => setTrendingPaused(true)}
              onMouseLeave={() => setTrendingPaused(false)}
            >
              <span className="hero-trending-label">Trending</span>
              <span className="hero-trending-name" key={activeTrending.slug}>{activeTrending.name}</span>
              <ArrowRight size={14} aria-hidden="true" />
            </Link>
          )}
        </div>
      </div>
      <div className="hero-scroll"><span>Scroll to explore</span><ChevronDown size={18} /></div>
    </section>
  )
}

function DescriptionContent({ value, className = '', listClassName = '' }) {
  const lines = parseDescriptionLines(value)
  if (!lines.length) return null
  if (lines.length === 1) return <p className={className || undefined}>{lines[0]}</p>
  return (
    <ul className={['description-bullet-list', listClassName].filter(Boolean).join(' ')}>
      {lines.map((line, index) => <li key={index}>{line}</li>)}
    </ul>
  )
}

function getPackageDestinationEntries(item) {
  if (Array.isArray(item?.destinations) && item.destinations.length) {
    return item.destinations.filter((dest) => dest?.name)
  }
  if (item?.destination) {
    return [{ id: item.destinationId || item.destinationSlug || item.destination, name: item.destination, slug: item.destinationSlug || '' }]
  }
  return []
}

function PackageCard({ item }) {
  const image = packageImageSource(item)
  const packagePath = `/packages/${item.slug}`
  const destinationLabel = getPackageDestinationEntries(item).map((dest) => dest.name).join(', ')
  const callForPrice = item.startingPrice === 'Call for price'
  return (
    <article className="package-card">
      <Link
        className={image ? 'card-image' : 'card-image card-image-empty'}
        to={packagePath}
        aria-label={`View ${item.name} details`}
      >
        {image ? <img src={optimizeCloudinaryUrl(image, 800)} alt={`${item.name}${destinationLabel ? ` in ${destinationLabel}` : ''}`} width="800" height="600" loading="lazy" decoding="async" /> : <Compass size={30} aria-hidden="true" />}
        {item.category && <span>{item.category}</span>}
        {item.departureType === 'fixed' && <span className="fixed-departure-badge">Fixed Departure</span>}
      </Link>
      <div className="card-body">
        <div className="card-meta"><span>{destinationLabel}</span><span>{item.durationDays ?? '—'} days / {item.durationNights ?? '—'} nights</span></div>
        <h3>{item.name}</h3>
        {(item.departureType === 'fixed' && item.nearestDepartureDate || item.route || item.startingLocations) && (
          <div className="card-trip-meta">
            {item.departureType === 'fixed' && item.nearestDepartureDate && (
              <p className="card-next-departure">
                <CalendarDays size={13} aria-hidden="true" />
                <span>Next: {formatDepartureDate(item.nearestDepartureDate)}</span>
              </p>
            )}
            {item.route && (
              <p className="card-route" title={item.route}>
                <RouteIcon size={13} aria-hidden="true" />
                <span>{item.route}</span>
              </p>
            )}
            {item.startingLocations && (
              <p className="card-starting-locations">
                <TrainFront size={12} aria-hidden="true" />
                <span>{item.startingLocations}</span>
              </p>
            )}
          </div>
        )}
        <div className="card-footer"><strong className={callForPrice ? 'call-for-price' : undefined}>{callForPrice ? item.startingPrice : `From ${item.startingPrice}`}</strong><Link to={packagePath} aria-label={`View ${item.name} details`}>View details <ArrowRight size={15} /></Link></div>
      </div>
    </article>
  )
}

function packageImageSource(item) {
  return item.image || packageImageFallbacks.find((placeholder) => placeholder.slug === item.slug)?.image || null
}

function FeaturedPackages() {
  const [featured, setFeatured] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const sectionRef = useRef(null)

  useEffect(() => {
    let active = true
    getFeaturedPackages()
      .then((items) => {
        if (active) setFeatured(items)
      })
      .catch(() => {
        if (active) {
          setFeatured([])
          setError('Featured journeys could not be loaded. Please try again.')
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [attempt])

  function retry() {
    setLoading(true)
    setError('')
    setAttempt((value) => value + 1)
  }

  useGSAP(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const heading = sectionRef.current.querySelector('.section-heading')
    if (!heading) return
    gsap.from(heading, {
      y: 24, opacity: 0, duration: 0.7,
      scrollTrigger: { trigger: sectionRef.current, start: 'top 82%', once: true },
    })
    const slides = sectionRef.current.querySelectorAll('.swiper-slide')
    if (slides.length) {
      gsap.from(slides, {
        y: 30, opacity: 0, duration: 0.65, stagger: 0.12,
        scrollTrigger: { trigger: sectionRef.current, start: 'top 76%', once: true },
      })
    }
  }, { scope: sectionRef, dependencies: [featured], revertOnUpdate: true })

  return (
    <section className="section section-cream featured-section" ref={sectionRef}>
      <div className="container">
        <SectionHeading eyebrow="THE TRAMPER EDIT" title={<>Explore Our <em>Travel Packages</em></>} copy="Discover thoughtfully selected journeys across India's most memorable landscapes." />
        {loading ? <p className="empty-content" role="status">Loading featured journeys…</p>
          : error ? <div className="empty-content" role="alert">{error} <button type="button" className="text-link" onClick={retry}>Retry</button></div>
            : featured.length > 0 ? (
          <>
            <Swiper
              className="package-swiper"
              modules={[Navigation, Pagination, A11y, Keyboard]}
              spaceBetween={18}
              slidesPerView={1.08}
              navigation={{ nextEl: '.package-next', prevEl: '.package-prev' }}
              pagination={{ clickable: true, el: '.package-pagination' }}
              keyboard={{ enabled: true }}
              breakpoints={{ 681: { slidesPerView: 2 }, 1024: { slidesPerView: 3.25 }, 1280: { slidesPerView: 3.75 } }}
              a11y={{ enabled: true }}
            >
              {featured.map((item) => <SwiperSlide key={item.id}><PackageCard item={item} /></SwiperSlide>)}
            </Swiper>
            <div className="carousel-controls package-controls">
              <div className="package-pagination" />
              {featured.length > 1 && <div className="carousel-arrows"><button className="carousel-arrow package-prev" aria-label="Previous featured packages"><ChevronLeft size={18} /></button><button className="carousel-arrow package-next" aria-label="Next featured packages"><ChevronRight size={18} /></button></div>}
            </div>
          </>
        ) : <p className="empty-content" role="status">No featured journeys are currently published.</p>}
        <div className="section-link"><Link className="text-link" to="/packages">View all packages <ArrowRight size={17} /></Link></div>
      </div>
    </section>
  )
}

const benefits = [
  [Compass, 'Handpicked destinations', 'Thoughtful routes that lead beyond the obvious.'],
  [Sparkles, 'Personalised itineraries', 'Journeys shaped around the way you want to travel.'],
  [ShieldCheck, 'Travel assistance', 'A considered helping hand, whenever you need it.'],
  [HeartHandshake, 'Memorable experiences', 'The little details that stay with you long after.'],
]

function Benefits() {
  const sectionRef = useRef(null)
  useGSAP(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    gsap.from(sectionRef.current.querySelector('.section-heading'), {
      y: 24, opacity: 0, duration: 0.7,
      scrollTrigger: { trigger: sectionRef.current, start: 'top 82%', once: true },
    })
    gsap.from(sectionRef.current.querySelectorAll('.benefit-card'), {
      y: 28, opacity: 0, duration: 0.65, stagger: 0.12,
      scrollTrigger: { trigger: sectionRef.current, start: 'top 72%', once: true },
    })
  }, { scope: sectionRef })

  return <section className="section benefits-section" ref={sectionRef}><div className="container"><SectionHeading eyebrow="WHY TRAMPER" title={<>Why Travel With <em>TRAMPER?</em></>} copy="Thoughtful journeys, personal assistance and experiences worth remembering." /><div className="benefit-grid">{benefits.map(([Icon, title, copy]) => <article className="benefit-card" key={title}><span className="benefit-icon"><Icon size={25} strokeWidth={1.7} /></span><div className="benefit-copy"><h3>{title}</h3><p>{copy}</p></div></article>)}</div></div></section>
}

function FixedDeparturesHighlight() {
  const [packages, setPackages] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    getPublishedPackages()
      .then((items) => {
        if (!active) return
        const upcoming = items
          .filter((item) => item.departureType === 'fixed' && item.nearestDepartureDate)
          .sort((left, right) => left.nearestDepartureDate.localeCompare(right.nearestDepartureDate))
          .slice(0, 3)
        setPackages(upcoming)
      })
      .catch(() => {
        if (active) setError('Upcoming fixed departures could not be loaded.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [])

  return (
    <section className="fixed-departures-highlight" aria-labelledby="fixed-departures-title">
      <div className="container">
        <div className="fixed-departures-heading">
          <div>
            <span className="eyebrow">TRAVEL TOGETHER</span>
            <h2 id="fixed-departures-title">Upcoming <em>Group Trips</em></h2>
          </div>
          <Link to="/packages?type=fixed">All fixed departures <ArrowRight size={15} aria-hidden="true" /></Link>
        </div>
        {loading ? <p className="fixed-departures-status" role="status">Loading upcoming group trips…</p>
          : error ? <p className="fixed-departures-status" role="alert">{error}</p>
            : packages.length
              ? <div className="fixed-departures-list">{packages.map((item) => {
                const nextDeparture = item.upcomingDepartures[0]?.departure_date || item.nearestDepartureDate
                const price = item.startingPrice === 'Call for price' || item.startingPrice === 'Dates to be announced'
                  ? 'Call for price'
                  : item.startingPrice
                return (
                  <Link className="fixed-departure-highlight-card" to={`/packages/${item.slug}`} key={item.id}>
                    <span className="fixed-departure-highlight-name">{item.name}</span>
                    <span className="fixed-departure-highlight-date"><CalendarDays size={14} aria-hidden="true" />{formatDepartureDate(nextDeparture)}</span>
                    <strong>{price}</strong>
                  </Link>
                )
              })}</div>
              : <p className="fixed-departures-status" role="status">New group departure dates will be announced soon.</p>}
      </div>
    </section>
  )
}

function getDestinationCardContent(item) {
  const fallback = destinationImageFallbacks.find((destination) => (
    destinationNameToSlug(destination.name) === item.slug
    || destination.name.toLocaleLowerCase() === item.name.toLocaleLowerCase()
  ))
  return {
    image: item.image || fallback?.image,
    region: item.region || fallback?.region,
    tagline: item.tagline || item.description || fallback?.tagline,
  }
}

function DestinationCard({ item, explore = false }) {
  const { image, region, tagline } = getDestinationCardContent(item)

  return (
    <Link
      className="destination-list-card"
      to={`/destinations/${item.slug || destinationNameToSlug(item.name)}`}
    >
      <div className={image ? 'destination-list-card-media' : 'destination-list-card-media is-empty'}>
        {image
          ? <img src={optimizeCloudinaryUrl(image, 800)} alt={item.name} width="800" height="600" loading="lazy" decoding="async" />
          : <Compass size={30} aria-hidden="true" />}
      </div>
      <div className="destination-list-card-body">
        {region && <span className="destination-list-card-region">{region}</span>}
        <h3>{item.name}</h3>
        {tagline && <p>{tagline}</p>}
        {explore && <span className="destination-list-card-cta">Explore destination <ArrowRight size={14} aria-hidden="true" /></span>}
      </div>
    </Link>
  )
}

function FeaturedDestinationCard({ item }) {
  const [imageError, setImageError] = useState(false)
  const { image, region, tagline } = getDestinationCardContent(item)
  const destinationPath = `/destinations/${item.slug || destinationNameToSlug(item.name)}`

  return (
    <article className={`destination-card destination-carousel-card${!image || imageError ? ' destination-card-empty' : ''}`}>
      {image && !imageError && (
        <Link className="destination-card-image" to={destinationPath} aria-label={`View ${item.name} destination`}>
          <img
            src={optimizeCloudinaryUrl(image, 800)}
            alt=""
            width="960"
            height="640"
            loading="lazy"
            decoding="async"
            onError={() => setImageError(true)}
          />
        </Link>
      )}
      <div>
        {region && <span>{region}</span>}
        <h3><Link to={destinationPath}>{item.name}</Link></h3>
        {tagline && <p>{tagline}</p>}
        <Link className="destination-explore-link" to={destinationPath}>
          Explore Packages <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </div>
    </article>
  )
}

function Destinations() {
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [paused, setPaused] = useState(false)
  const [interactionVersion, setInteractionVersion] = useState(0)
  const swiperRef = useRef(null)

  useEffect(() => {
    let active = true
    getPublishedDestinations()
      .then((destinations) => {
        if (active) setItems(destinations)
      })
      .catch(() => {
        if (active) {
          setItems([])
          setError('Destinations could not be loaded. Please try again.')
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [attempt])

  useEffect(() => {
    if (items.length <= 1 || paused) return undefined
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (reducedMotion.matches) return undefined
    const timer = window.setInterval(() => {
      const swiper = swiperRef.current
      if (!swiper || swiper.destroyed || reducedMotion.matches) return
      if (swiper.isEnd) swiper.slideTo(0)
      else swiper.slideNext()
    }, 3800)
    return () => window.clearInterval(timer)
  }, [items.length, paused, interactionVersion])

  function retry() {
    setLoading(true)
    setError('')
    setAttempt((value) => value + 1)
  }

  return (
    <section className="section destinations-section">
      <div className="destination-heading-wrap"><div className="container"><SectionHeading eyebrow="FIND YOUR HORIZON" title={<>Where Will You <em>Go Next?</em></>} /></div></div>
      {loading ? <div className="container"><p className="empty-content" role="status">Loading destinations…</p></div>
        : error ? <div className="container"><p className="empty-content" role="alert">{error} <button type="button" className="text-link" onClick={retry}>Retry</button></p></div>
          : items.length ? <div
            className="container destination-carousel-shell"
            onMouseEnter={() => setPaused(true)}
            onMouseLeave={() => setPaused(false)}
          >
            <Swiper
              className="destination-carousel"
              role="region"
              aria-label="Featured destinations"
              modules={[Navigation, A11y, Keyboard]}
              onSwiper={(swiper) => { swiperRef.current = swiper }}
              slidesPerView={1}
              spaceBetween={12}
              breakpoints={{
                681: { slidesPerView: 2, spaceBetween: 16 },
                1024: { slidesPerView: 3, spaceBetween: 18 },
              }}
              navigation={{
                prevEl: '.featured-destination-prev',
                nextEl: '.featured-destination-next',
              }}
              keyboard={{ enabled: true, onlyInViewport: true }}
              a11y={{ enabled: true, prevSlideMessage: 'Previous destination', nextSlideMessage: 'Next destination' }}
              rewind
              watchOverflow
              speed={350}
            >
              {items.map((item) => (
                <SwiperSlide key={item.id}>
                  <FeaturedDestinationCard item={item} />
                </SwiperSlide>
              ))}
            </Swiper>
            {items.length > 1 && (
              <div className="carousel-controls destination-carousel-controls">
                <div className="carousel-arrows">
                  <button
                    className="carousel-arrow featured-destination-prev"
                    type="button"
                    aria-label="Previous destinations"
                    onClick={() => setInteractionVersion((value) => value + 1)}
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <button
                    className="carousel-arrow featured-destination-next"
                    type="button"
                    aria-label="Next destinations"
                    onClick={() => setInteractionVersion((value) => value + 1)}
                  >
                    <ChevronRight size={18} />
                  </button>
                </div>
              </div>
            )}
          </div> : <div className="container"><p className="empty-content" role="status">No published destinations are currently available.</p></div>}
    </section>
  )
}

function AboutPreview() {
  const sectionRef = useRef(null)
  useGSAP(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const mobile = window.matchMedia('(max-width: 680px)').matches
    gsap.from(sectionRef.current.querySelector('.about-image'), {
      x: mobile ? 0 : -30, y: mobile ? 16 : 0, opacity: 0, duration: 0.8,
      scrollTrigger: { trigger: sectionRef.current, start: 'top 78%', once: true },
    })
    gsap.from(sectionRef.current.querySelectorAll('.about-copy .section-heading, .about-highlights li, .about-copy .button'), {
      y: 22, opacity: 0, duration: 0.6, stagger: 0.1,
      scrollTrigger: { trigger: sectionRef.current, start: 'top 72%', once: true },
    })
    if (!window.matchMedia('(max-width: 680px)').matches) {
      gsap.to(sectionRef.current.querySelector('.about-image img'), {
        yPercent: -5, ease: 'none',
        scrollTrigger: { trigger: sectionRef.current, start: 'top bottom', end: 'bottom top', scrub: true },
      })
    }
  }, { scope: sectionRef })

  return (
    <section className="section section-cream" id="about" ref={sectionRef}>
      <div className="container about-preview">
        <div className="about-image">
          <img src="/assets/about_section.jpg" alt="Travellers walking through a mountain landscape" width="2304" height="1728" loading="lazy" decoding="async" />
          <span className="about-image-label">Journey beyond the ordinary</span>
        </div>
        <div className="about-copy">
          <SectionHeading
            eyebrow="ABOUT TRAMPER INDIA"
            title="More Than Just Travel"
            copy="TRAMPER India brings destinations, curated packages, and trip details together to help you explore and plan your next journey."
          />
          <ul className="about-highlights">
            <li>Explore destinations</li>
            <li>Browse curated packages</li>
            <li>Review itineraries and package details</li>
          </ul>
          <Link className="button button-dark" to="/packages">Explore packages <ArrowRight size={17} /></Link>
        </div>
      </div>
    </section>
  )
}

function Gallery() {
  const [paused, setPaused] = useState(false)
  const [lightboxIndex, setLightboxIndex] = useState(null)
  const closeButtonRef = useRef(null)
  const sectionRef = useRef(null)
  const { images, loading, error } = usePublicGalleryImages()

  useEffect(() => {
    if (lightboxIndex === null) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeButtonRef.current?.focus()
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setLightboxIndex(null)
      if (event.key === 'ArrowRight') setLightboxIndex((index) => (index + 1) % images.length)
      if (event.key === 'ArrowLeft') setLightboxIndex((index) => (index - 1 + images.length) % images.length)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [images.length, lightboxIndex])

  useGSAP(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    gsap.from(sectionRef.current.querySelector('.section-heading'), {
      y: 24, opacity: 0, duration: 0.7,
      scrollTrigger: { trigger: sectionRef.current, start: 'top 82%', once: true },
    })
  }, { scope: sectionRef })

  const rowSplitIndex = Math.ceil(images.length / 2)
  const rowOneItems = images.length > 1 ? images.slice(0, rowSplitIndex) : images
  const rowTwoItems = images.length > 1
    ? images.slice(rowSplitIndex).reverse()
    : [...images].reverse()
  const rowOne = [...rowOneItems, ...rowOneItems]
  const doubledRowTwo = [...rowTwoItems, ...rowTwoItems]
  const rowOneDuration = `${Math.max(24, rowOneItems.length * 6)}s`
  const rowTwoDuration = `${Math.max(24, rowTwoItems.length * 6)}s`

  return (
    <section className="section gallery-section" ref={sectionRef}>
      <div className="container">
        <div className="gallery-heading-row"><SectionHeading eyebrow="FIELD NOTES" title="Moments Worth Exploring" />{images.length > 0 && <button className="gallery-toggle" type="button" onClick={() => setPaused((value) => !value)} aria-pressed={paused}>{paused ? <Play size={16} /> : <Pause size={16} />}{paused ? 'Play gallery' : 'Pause gallery'}</button>}</div>
        {loading ? <p className="empty-content" role="status">Loading published Gallery images…</p>
          : error ? <p className="empty-content" role="alert">Gallery images are temporarily unavailable.</p>
            : images.length ? <div className={paused ? 'moving-gallery is-paused' : 'moving-gallery'}>
              <div className="moving-row moving-row-one" style={{ '--marquee-duration': rowOneDuration }}>{rowOne.map((image, index) => <button type="button" key={`row-one-${image.id}-${index}`} onClick={() => setLightboxIndex(images.findIndex((item) => item.id === image.id))} aria-label={`Open ${image.alt_text}`}><img src={optimizeCloudinaryUrl(image.secure_url, 400)} alt={image.alt_text} width="300" height="220" loading="lazy" decoding="async" /></button>)}</div>
              <div className="moving-row moving-row-two" style={{ '--marquee-duration': rowTwoDuration }}>{doubledRowTwo.map((image, index) => <button type="button" key={`row-two-${image.id}-${index}`} onClick={() => setLightboxIndex(images.findIndex((item) => item.id === image.id))} aria-label={`Open ${image.alt_text}`}><img src={optimizeCloudinaryUrl(image.secure_url, 400)} alt={image.alt_text} width="300" height="220" loading="lazy" decoding="async" /></button>)}</div>
            </div> : <p className="empty-content" role="status">Published Gallery images will appear here.</p>}
        <div className="section-link"><Link className="text-link" to="/gallery">Visit the gallery <ArrowRight size={17} /></Link></div>
      </div>
      {lightboxIndex !== null && images[lightboxIndex] && <div className="lightbox" role="dialog" aria-modal="true" aria-label="Travel image viewer"><button className="lightbox-backdrop" aria-label="Close image viewer" onClick={() => setLightboxIndex(null)} /><button ref={closeButtonRef} className="lightbox-close" type="button" onClick={() => setLightboxIndex(null)} aria-label="Close"><X size={22} /></button><button className="lightbox-arrow lightbox-prev" type="button" onClick={() => setLightboxIndex((lightboxIndex - 1 + images.length) % images.length)} aria-label="Previous image"><ChevronLeft size={24} /></button><img src={images[lightboxIndex].secure_url} alt={images[lightboxIndex].alt_text} /><button className="lightbox-arrow lightbox-next" type="button" onClick={() => setLightboxIndex((lightboxIndex + 1) % images.length)} aria-label="Next image"><ChevronRight size={24} /></button></div>}
    </section>
  )
}

function Testimonials() {
  const sectionRef = useRef(null)
  useGSAP(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    gsap.from(sectionRef.current.querySelectorAll('.testimonial-heading, .google-reviews-feed'), {
      y: 24, opacity: 0, duration: 0.7, stagger: 0.12,
      scrollTrigger: { trigger: sectionRef.current, start: 'top 78%', once: true },
    })
  }, { scope: sectionRef })

  return (
    <section className="section testimonials-section" id="reviews" ref={sectionRef}>
      <div className="container">
        <div className="testimonial-heading"><SectionHeading eyebrow="TRAVELLER STORIES" title={<>Stories From Our <em>Travellers</em></>} copy="Discover what travellers are saying about their TRAMPER India experience." /></div>
        <GoogleReviewsSection />
      </div>
    </section>
  )
}

function Enquiry() {
  const { settings } = usePublicCompanySettings()
  const whatsappUrl = buildWhatsAppUrl(settings.whatsappNumber)
  const sectionRef = useRef(null)
  useGSAP(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    gsap.from(sectionRef.current.querySelectorAll('.enquiry-content > *'), {
      y: 24, opacity: 0, duration: 0.65, stagger: 0.11,
      scrollTrigger: { trigger: sectionRef.current, start: 'top 78%', once: true },
    })
  }, { scope: sectionRef })

  return <section className="enquiry-section" ref={sectionRef}><div className="enquiry-image" aria-hidden="true"><img src={optimizeCloudinaryUrl('/assets/bkg_image.jpg')} alt="" width="2986" height="1280" loading="lazy" decoding="async" /></div><div className="container enquiry-content"><span className="eyebrow light">YOUR NEXT CHAPTER</span><h2>Your Next Adventure<br /><em>Starts Here.</em></h2><p>Tell us where you want to go. Share a few details and our team can help you explore the right journey.</p><div className="hero-actions"><Link className="button" to="/contact" state={{ enquiry: { source: 'home_enquiry' } }}>Enquire now <ArrowRight size={17} /></Link>{whatsappUrl && <a className="button button-outline-light" href={whatsappUrl} target="_blank" rel="noopener noreferrer"><MessageCircle size={16} />WhatsApp us</a>}</div></div></section>
}

function getSocialLinks(settings) {
  return [
    { label: 'Instagram', href: settings.instagramUrl, Icon: InstagramIcon },
    { label: 'Facebook', href: settings.facebookUrl, Icon: Share2 },
    { label: 'YouTube', href: settings.youtubeUrl, Icon: CirclePlay },
  ].filter((item) => isSafeHttpsUrl(item.href))
}

function InstagramIcon({ size = 18 }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.5" cy="6.5" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  )
}

function CompanySocialLinks({ settings }) {
  const links = getSocialLinks(settings)
  if (!links.length) return null
  return (
    <div className="company-social-links" role="group" aria-label="TRAMPER social media">
      {links.map(({ label, href, Icon }) => <a key={label} href={href} target="_blank" rel="noopener noreferrer" aria-label={label === 'Instagram' ? 'Instagram tramper.india' : label}><Icon size={18} />{label === 'Instagram' && <span>tramper.india</span>}</a>)}
    </div>
  )
}

function buildMapsUrl(address) {
  const trimmed = String(address || '').trim()
  return trimmed
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(trimmed)}`
    : ''
}

function Footer() {
  const { settings } = usePublicCompanySettings()
  const whatsappUrl = buildWhatsAppUrl(settings.whatsappNumber)
  const phoneHref = buildTelephoneHref(settings.contactPhone)
  const addressMapsUrl = buildMapsUrl(settings.officeAddress)
  const hasSocialLinks = getSocialLinks(settings).length > 0
  const footerRef = useRef(null)
  useGSAP(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    gsap.from(footerRef.current.querySelectorAll('.footer-grid > *, .footer-bottom'), {
      y: 18, opacity: 0, duration: 0.55, stagger: 0.06,
      scrollTrigger: { trigger: footerRef.current, start: 'top 88%', once: true },
    })
  }, { scope: footerRef })

  return (
    <footer className="site-footer" ref={footerRef}>
      <div className="container footer-grid">
        <div className="footer-brand">
          <Logo />
          <div className="footer-brand-text">
            <span className="footer-brand-title">TRAMPER</span>
            <p className="footer-tagline">{company.tagline}</p>
          </div>
        </div>
        <div><h3>Explore</h3>{navItems.map((item) => <Link key={item.href} to={item.href}>{item.label}</Link>)}</div>
        <div>
          <h3>Contact</h3>
          {settings.contactEmail && <a href={`mailto:${settings.contactEmail}`}>{settings.contactEmail}</a>}
          {phoneHref && <a href={phoneHref}>{settings.contactPhone}</a>}
          {settings.officeAddress && (
            addressMapsUrl
              ? <a className="footer-address" href={addressMapsUrl} target="_blank" rel="noopener noreferrer">{settings.officeAddress}</a>
              : <span className="footer-address">{settings.officeAddress}</span>
          )}
          {whatsappUrl && <a href={whatsappUrl} target="_blank" rel="noopener noreferrer">WhatsApp</a>}
        </div>
        <div><h3>Stay connected</h3>{hasSocialLinks ? <CompanySocialLinks settings={settings} /> : <p className="footer-social-empty">Social links will appear here when available.</p>}</div>
      </div>
      <div className="container footer-bottom">
        <span className="footer-copyright">© {currentYear} TRAMPER India. All rights reserved.</span>
        <span className="footer-legal-links"><Link to="/privacy">Privacy</Link><Link to="/terms">Terms</Link></span>
      </div>
    </footer>
  )
}

function Home() {
  const location = useLocation()

  useEffect(() => {
    if (location.pathname !== '/' || !['#about', '#reviews'].includes(location.hash)) return undefined

    const targetSection = document.getElementById(location.hash.slice(1))
    if (!targetSection) return undefined

    let observer
    let settleTimer
    let maxTimer
    const stopTracking = () => {
      observer?.disconnect()
      window.clearTimeout(settleTimer)
      window.clearTimeout(maxTimer)
      window.removeEventListener('wheel', stopTracking)
      window.removeEventListener('touchstart', stopTracking)
      window.removeEventListener('pointerdown', stopTracking)
      window.removeEventListener('keydown', stopTracking)
    }
    const scrollToTarget = () => targetSection.scrollIntoView({ block: 'start' })
    const frame = window.requestAnimationFrame(() => {
      scrollToTarget()
      if (typeof ResizeObserver === 'undefined') return

      observer = new ResizeObserver(() => {
        scrollToTarget()
        window.clearTimeout(settleTimer)
        settleTimer = window.setTimeout(stopTracking, 1000)
      })
      for (let section = targetSection.previousElementSibling; section; section = section.previousElementSibling) {
        observer.observe(section)
      }
      settleTimer = window.setTimeout(stopTracking, 1000)
      maxTimer = window.setTimeout(stopTracking, 6000)
      window.addEventListener('wheel', stopTracking, { once: true, passive: true })
      window.addEventListener('touchstart', stopTracking, { once: true, passive: true })
      window.addEventListener('pointerdown', stopTracking, { once: true })
      window.addEventListener('keydown', stopTracking, { once: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      stopTracking()
    }
  }, [location.hash, location.key, location.pathname])

  return <><Header /><main><Hero /><FixedDeparturesHighlight /><FeaturedPackages /><Benefits /><Destinations /><AboutPreview /><Gallery /><Testimonials /><Enquiry /></main><Footer /></>
}

function StarterPage({ title, eyebrow, copy }) {
  return <><Header /><main className="starter-page container"><span className="eyebrow">{eyebrow}</span><h1>{title}</h1><p>{copy}</p><Link className="button" to="/">Back home <ArrowRight size={17} /></Link></main><Footer /></>
}

function ContactPage() {
  const { settings, loading: settingsLoading, error } = usePublicCompanySettings()
  const location = useLocation()
  const routeEnquiry = location.state?.enquiry || null
  const packageSlug = routeEnquiry?.packageSlug || ''
  const packageId = routeEnquiry?.packageId || ''
  const packageContextKey = packageSlug ? `${packageId}:${packageSlug}` : ''
  const [packageResolution, setPackageResolution] = useState(null)
  const packageResolutionIsCurrent = packageResolution?.key === packageContextKey
  const packageSelection = packageResolutionIsCurrent ? packageResolution.packageSelection : null
  const packageStatus = packageSlug
    ? packageResolutionIsCurrent
      ? packageResolution.status
      : 'Checking the selected published package…'
    : ''
  const whatsappUrl = buildWhatsAppUrl(settings.whatsappNumber)
  const phoneHref = buildTelephoneHref(settings.contactPhone)
  const addressMapsUrl = buildMapsUrl(settings.officeAddress)
  const contactMethods = [
    { label: 'Email', value: settings.contactEmail, href: settings.contactEmail ? `mailto:${settings.contactEmail}` : '', Icon: Mail },
    { label: 'Phone', value: settings.contactPhone, href: phoneHref, Icon: Phone },
    { label: 'WhatsApp', value: settings.whatsappNumber, href: whatsappUrl, Icon: MessageCircle },
    { label: 'Office address', value: settings.officeAddress, href: addressMapsUrl, Icon: MapPin },
  ].filter((item) => item.value && item.href)

  useEffect(() => {
    let active = true
    if (!packageSlug) return () => { active = false }
    getPackageBySlug(packageSlug)
      .then((packageRecord) => {
        if (!active) return
        if (!packageRecord || (packageId && packageRecord.id !== packageId)) {
          setPackageResolution({
            key: packageContextKey,
            packageSelection: null,
            status: 'The selected package could not be verified. You can still enter a package or destination.',
          })
          return
        }
        const requestedBatch = packageRecord.upcomingDepartures.find((batch) => batch.id === routeEnquiry?.batchId)
        const requestedSnapshot = routeEnquiry?.batchSnapshot
        const requestedBatchChanged = Boolean(routeEnquiry?.batchId && requestedSnapshot && (
          !requestedBatch
          || requestedBatch.departure_date !== requestedSnapshot.departureDate
          || requestedBatch.return_date !== requestedSnapshot.returnDate
          || getEffectiveDeparturePrice(requestedBatch, packageRecord.price) !== requestedSnapshot.effectivePrice
        ))
        setPackageResolution({
          key: packageContextKey,
          packageSelection: {
            id: packageRecord.id,
            slug: packageRecord.slug,
            name: packageRecord.name,
            departureType: packageRecord.departureType,
            batches: packageRecord.upcomingDepartures,
            price: packageRecord.price,
            priceBasis: packageRecord.priceBasis,
            requestedBatchId: requestedBatchChanged ? '__needs_reselection__' : routeEnquiry?.batchId || '',
          },
          status: requestedBatchChanged
            ? 'Departure details changed. Review the current dates and price, then select the batch again.'
            : '',
        })
      })
      .catch(() => {
        if (!active) return
        setPackageResolution({
          key: packageContextKey,
          packageSelection: null,
          status: 'The selected package could not be verified. You can still enter a package or destination.',
        })
      })
    return () => { active = false }
  }, [
    packageContextKey,
    packageId,
    packageSlug,
    routeEnquiry?.batchId,
    routeEnquiry?.batchSnapshot,
    routeEnquiry?.batchSnapshot?.departureDate,
    routeEnquiry?.batchSnapshot?.returnDate,
    routeEnquiry?.batchSnapshot?.effectivePrice,
  ])

  return (
    <>
      <Header />
      <main className="starter-page container contact-page">
        <span className="eyebrow">LET'S TALK</span>
        <h1>Contact TRAMPER India</h1>
        <p>Tell us a little about the journey you have in mind, or reach out to us directly.</p>
        <div className="contact-content-grid">
          <EnquiryForm
            packageSelection={packageSelection}
            packageStatus={packageStatus}
            source={routeEnquiry?.source || 'contact_page'}
            onAccepted={() => setPackageResolution({
              key: packageContextKey,
              packageSelection: null,
              status: '',
            })}
          />
          <aside className="contact-information">
            <span className="eyebrow">HERE TO HELP</span>
            <h2>Reach TRAMPER India</h2>
            <p>Prefer to speak with us directly? Use any of the contact details below.</p>
            {error && <p className="contact-settings-error" role="status">{error}</p>}
            {!error && contactMethods.length > 0 && <div className="contact-methods">
              {contactMethods.map(({ label, value, href, Icon }) => {
                const isExternal = label === 'WhatsApp' || label === 'Office address'
                return (
                  <article key={label}>
                    <Icon size={20} />
                    <div>
                      <strong>{label}</strong>
                      <a
                        href={href}
                        target={isExternal ? '_blank' : undefined}
                        rel={isExternal ? 'noopener noreferrer' : undefined}
                      >
                        {value}
                      </a>
                    </div>
                  </article>
                )
              })}
            </div>}
            {!settingsLoading && !error && contactMethods.length === 0 && <p className="contact-empty">Contact information has not been added yet.</p>}
            <CompanySocialLinks settings={settings} />
            <Link className="button contact-back-home" to="/">Back home <ArrowRight size={17} /></Link>
          </aside>
        </div>
      </main>
      <Footer />
    </>
  )
}

function PublicStatusPage({ eyebrow, title, copy, onRetry, role = 'status', loading = false }) {
  return (
    <>
      <Header />
      <main className={`starter-page container${loading ? ' public-loading-page' : ''}`}>
        <span className="eyebrow">{eyebrow}</span>
        <h1>{title}</h1>
        <p role={role}>{copy}</p>
        {onRetry && <button type="button" className="button" onClick={onRetry}>Try again</button>}
      </main>
      <Footer />
    </>
  )
}

function getPackageStartingPriceAmount(item) {
  if (item.price !== null && item.price !== undefined && item.price !== '') {
    const amount = Number(item.price)
    if (Number.isFinite(amount)) return amount
  }
  const displayedAmount = String(item.startingPrice || '').replace(/[^\d.]/g, '')
  if (!displayedAmount) return null
  const amount = Number(displayedAmount)
  return Number.isFinite(amount) ? amount : null
}

function PackagesPage() {
  const [packageRecords, setPackageRecords] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [searchParams, setSearchParams] = useSearchParams()
  const search = (searchParams.get('search') || '').trim().toLocaleLowerCase()
  const destinationFilter = searchParams.get('destination') || ''
  const daysFilter = searchParams.get('days') || ''
  const priceFilter = searchParams.get('price') || ''
  const fixedOnly = searchParams.get('type') === 'fixed'

  useEffect(() => {
    let active = true
    getPublishedPackages()
      .then((items) => {
        if (active) setPackageRecords(items)
      })
      .catch(() => {
        if (active) {
          setPackageRecords([])
          setError('Published packages could not be loaded.')
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [attempt])

  function retry() {
    setLoading(true)
    setError('')
    setAttempt((value) => value + 1)
  }

  const destinationOptions = [...new Set(packageRecords.flatMap((item) => (
    getPackageDestinationEntries(item).map((destination) => destination.name).filter(Boolean)
  )))].sort((left, right) => left.localeCompare(right))
  const visiblePackages = packageRecords.filter((item) => {
    const matchesSearch = [
      item.name,
      item.destination,
      ...(item.destinationNames || []),
      item.category,
    ].some((value) => value?.toLocaleLowerCase().includes(search))
    const matchesDestination = !destinationFilter
      || getPackageDestinationEntries(item).some((destination) => destination.name === destinationFilter)
    const days = Number(item.durationDays)
    const matchesDays = !daysFilter
      || (daysFilter === '1-3' && days >= 1 && days <= 3)
      || (daysFilter === '4-6' && days >= 4 && days <= 6)
      || (daysFilter === '7+' && days >= 7)
    const amount = getPackageStartingPriceAmount(item)
    const matchesPrice = !priceFilter
      || (priceFilter === 'under-10000' && amount !== null && amount < 10000)
      || (priceFilter === '10000-20000' && amount !== null && amount >= 10000 && amount < 20000)
      || (priceFilter === '20000-plus' && amount !== null && amount >= 20000)
      || (priceFilter === 'call' && amount === null)
    return matchesSearch && matchesDestination && matchesDays && matchesPrice
      && (!fixedOnly || item.departureType === 'fixed')
  }).sort((left, right) => {
    const leftIsPricedFixed = left.departureType === 'fixed' && getPackageStartingPriceAmount(left) !== null
    const rightIsPricedFixed = right.departureType === 'fixed' && getPackageStartingPriceAmount(right) !== null
    return Number(rightIsPricedFixed) - Number(leftIsPricedFixed)
  })

  function updateFilter(key, value) {
    const nextParams = new URLSearchParams(searchParams)
    if (value) nextParams.set(key, value)
    else nextParams.delete(key)
    setSearchParams(nextParams)
  }

  return (
    <>
      <Header />
      <main className="catalog-page">
        <section className="catalog-hero"><div className="container"><span className="eyebrow">TRAMPER COLLECTION</span><h1>Explore <em>Our Packages</em></h1><p>Find a journey shaped around the place you want to discover.</p></div></section>
        <section className="section catalog-section"><div className="container">
          <div className="package-filter-toolbar" aria-label="Filter packages">
            <label>
              <span>Destination</span>
              <select value={destinationFilter} onChange={(event) => updateFilter('destination', event.target.value)}>
                <option value="">All destinations</option>
                {destinationOptions.map((destination) => <option value={destination} key={destination}>{destination}</option>)}
              </select>
            </label>
            <label>
              <span>Days</span>
              <select value={daysFilter} onChange={(event) => updateFilter('days', event.target.value)}>
                <option value="">All durations</option>
                <option value="1-3">1–3 days</option>
                <option value="4-6">4–6 days</option>
                <option value="7+">7+ days</option>
              </select>
            </label>
            <label>
              <span>Price</span>
              <select value={priceFilter} onChange={(event) => updateFilter('price', event.target.value)}>
                <option value="">All prices</option>
                <option value="under-10000">Under ₹10k</option>
                <option value="10000-20000">₹10k–₹20k</option>
                <option value="20000-plus">₹20k+</option>
                <option value="call">Call for price</option>
              </select>
            </label>
            {fixedOnly && <span className="fixed-filter-indicator">Fixed departures</span>}
          </div>
          {loading ? <p className="empty-content" role="status">Loading published packages…</p>
            : error ? <p className="empty-content" role="alert">{error} <button type="button" className="text-link" onClick={retry}>Retry</button></p>
              : visiblePackages.length ? <div className="catalog-grid">{visiblePackages.map((item) => <PackageCard key={item.id} item={item} />)}</div>
                : <p className="empty-content" role="status">{search || destinationFilter || daysFilter || priceFilter || fixedOnly ? 'No packages match these filters.' : 'No published packages are currently available.'}</p>}
        </div></section>
      </main>
      <Footer />
    </>
  )
}

function parseHotelOptions(value) {
  return String(value || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const separatorIndex = line.indexOf('|')
      if (separatorIndex !== -1) {
        const label = line.slice(0, separatorIndex).trim()
        const candidate = line.slice(separatorIndex + 1).trim()
        try {
          const parsed = new URL(candidate)
          if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && label) {
            return { label, url: parsed.toString() }
          }
        } catch {
          // Fall back to Google Maps search when the value after | is not a valid URL.
        }
      }
      return { label: line, url: buildMapsUrl(line) }
    })
}

function safeHotelMapUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
  } catch {
    return ''
  }
}

function renderTravelNote(note) {
  const match = String(note).match(/^([^:\r\n]{2,60}):\s+(.+)$/s)
  if (!match || /^https?$/i.test(match[1].trim())) return note
  return (
    <>
      <strong>{match[1].trim()}:</strong> {match[2]}
    </>
  )
}

function PackageDetailsPage() {
  const { slug } = useParams()
  const setMobilePackage = useContext(PackageActionContext)
  const [item, setItem] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [loadedSlug, setLoadedSlug] = useState('')
  const [similarTrips, setSimilarTrips] = useState(null)
  const [openItineraryState, setOpenItineraryState] = useState({ slug, dayNumber: 1 })
  const openItineraryDay = openItineraryState.slug === slug ? openItineraryState.dayNumber : 1
  useEffect(() => {
    let active = true
    getPackageBySlug(slug)
      .then((packageRecord) => {
        if (active) {
          setItem(packageRecord)
          setError('')
        }
      })
      .catch(() => {
        if (active) {
          setItem(null)
          setError('Package details could not be loaded.')
        }
      })
      .finally(() => {
        if (active) {
          setLoadedSlug(slug)
          setLoading(false)
        }
      })
    return () => { active = false }
  }, [slug, attempt])

  useEffect(() => {
    const packageAction = item && loadedSlug === slug && !loading && !error
      ? { id: item.id, slug: item.slug, name: item.name, startingPrice: item.startingPrice }
      : null
    setMobilePackage?.(packageAction)
    return () => setMobilePackage?.(null)
  }, [error, item, loadedSlug, loading, setMobilePackage, slug])

  useEffect(() => {
    if (!item || item.slug !== slug || loadedSlug !== slug || loading || error) return
    updatePageMetadata({
      title: `${item.name} | TRAMPER India`,
      description: item.shortDescription || `Explore the itinerary, stays, pricing and departures for ${item.name} with TRAMPER India.`,
      image: packageImageSource(item) || DEFAULT_HERO_IMAGE_URL,
      url: window.location.href,
    })
  }, [error, item, loadedSlug, loading, slug])

  useEffect(() => {
    if (!item || !item.destinationId || loadedSlug !== slug || loading || error) {
      return undefined
    }
    let active = true
    getPackagesByDestination(item.destinationId)
      .then((packages) => {
        if (active) {
          setSimilarTrips({
            packageId: item.id,
            packages: packages.filter((candidate) => candidate.id !== item.id).slice(0, 3),
            error: false,
          })
        }
      })
      .catch((loadError) => {
        console.error('Unable to load similar trips.', loadError)
        if (active) setSimilarTrips({ packageId: item.id, packages: [], error: true })
      })
    return () => { active = false }
  }, [error, item, loadedSlug, loading, slug])

  function retry() {
    setLoading(true)
    setError('')
    setAttempt((value) => value + 1)
  }

  if (loading || loadedSlug !== slug) {
    return <PublicStatusPage eyebrow="TRAMPER JOURNEY" title="Loading package" copy="Fetching the published package details…" loading />
  }
  if (error) {
    return <PublicStatusPage eyebrow="TRAMPER JOURNEY" title="Package unavailable" copy={error} role="alert" onRetry={retry} />
  }
  if (!item) return <StarterPage eyebrow="404" title="Package not found" copy="This package is unavailable or the link may be incorrect." />

  const currentSimilarTrips = similarTrips?.packageId === item.id ? similarTrips : null
  const similarPackages = currentSimilarTrips?.packages || []
  const similarTripsError = currentSimilarTrips?.error || false
  const image = packageImageSource(item)
  const heroBackground = image ? `url("${image}")` : 'linear-gradient(135deg, #6d5948, #241a13)'
  const pricingTerms = parseTextEntries(item.pricingTerms)
  const pricingTermLines = new Set(pricingTerms)
  const travelNotes = item.notes.filter((note) => !pricingTermLines.has(note))
  const hotelOptions = parseHotelOptions(item.hotelOptions)
  const hotelCards = (item.hotels || []).filter((hotel) => (
    hotel.imageUrl || hotel.nights || hotel.city || hotel.name || hotel.isOrSimilar
    || hotel.dayLabel || hotel.meals || hotel.category || hotel.mapUrl
  ))
  const hasHotels = hotelCards.length > 0 || hotelOptions.length > 0
  const trainTimings = item.trainTimings || []
  const legacyTrainTimings = item.legacyTrainTimings?.trim() || ''
  const hasTrainTimings = trainTimings.length > 0 || Boolean(legacyTrainTimings)
  const packageDestinations = getPackageDestinationEntries(item)
  const destinationNamesLabel = packageDestinations.map((dest) => dest.name).join(', ')
  const enquiryState = {
    source: 'package_detail',
    packageId: item.id,
    packageSlug: item.slug,
  }
  const durationLabel = `${item.durationDays ?? '—'} days / ${item.durationNights ?? '—'} nights`
  const startingPrice = item.startingPrice
  const callForPrice = startingPrice === 'Call for price'
  const hasItinerary = item.itinerary.length > 0
  const hasInclusionsOrExclusions = item.inclusions.length > 0 || item.exclusions.length > 0
  const hasTravelNotes = travelNotes.length > 0
  const hasPlanAside = hasInclusionsOrExclusions
  const showPriceBasis = !callForPrice && startingPrice !== 'Dates to be announced' && item.priceBasis
  const inclusionsMarkup = hasInclusionsOrExclusions ? (
    <div className="package-detail-lists">
      {item.inclusions.length > 0 && (
        <article className="package-list-card is-included">
          <div className="package-list-card-header">
            <span className="package-list-header-icon" aria-hidden="true"><Check size={14} strokeWidth={2.5} /></span>
            <span className="eyebrow">WHAT&apos;S INCLUDED</span>
          </div>
          <ul className="package-inclusion-list">
            {item.inclusions.map((entry, index) => (
              <li key={`${entry}-${index}`}>
                <span className="package-list-icon" aria-hidden="true"><Check size={12} strokeWidth={2.6} /></span>
                <span>{entry}</span>
              </li>
            ))}
          </ul>
        </article>
      )}
      {item.exclusions.length > 0 && (
        <article className="package-list-card is-excluded">
          <div className="package-list-card-header">
            <span className="package-list-header-icon" aria-hidden="true"><Minus size={14} strokeWidth={2.5} /></span>
            <span className="eyebrow">NOT INCLUDED</span>
          </div>
          <ul className="package-exclusion-list">
            {item.exclusions.map((entry, index) => (
              <li key={`${entry}-${index}`}>
                <span className="package-list-icon" aria-hidden="true"><Minus size={12} strokeWidth={2.6} /></span>
                <span>{entry}</span>
              </li>
            ))}
          </ul>
        </article>
      )}
    </div>
  ) : null
  const travelNotesMarkup = hasTravelNotes ? (
    <article className="package-travel-notes-card">
      <div className="package-travel-notes-header">
        <span className="package-travel-notes-badge">Important travel information</span>
        <h2>Before you travel</h2>
      </div>
      <ul className="package-travel-notes-grid">
        {travelNotes.map((note, index) => <li key={`${note}-${index}`}>{renderTravelNote(note)}</li>)}
      </ul>
    </article>
  ) : null
  const itineraryList = (
    <div className="package-itinerary">
      {item.itinerary.map((day, index) => {
        const dayNumber = day.dayNumber ?? index + 1
        const title = day.title?.trim() || `Day ${dayNumber}`
        const isOpen = openItineraryDay === dayNumber
        const bodyId = `package-${item.id}-itinerary-day-${dayNumber}`
        const photo = day.imageUrl?.trim()
        const highlights = typeof day.highlights === 'string'
          ? day.highlights.split(/\r?\n|;/).map((highlight) => highlight.trim()).filter(Boolean)
          : []
        const stay = day.stay?.trim() || day.overnightLocation?.trim()
        const meals = day.meals?.trim()

        return (
          <article className={isOpen ? 'is-open' : ''} key={day.id || `${dayNumber}-${index}`}>
            <h3 className="package-itinerary-heading">
              <button
                type="button"
                className="package-itinerary-header"
                aria-expanded={isOpen}
                aria-controls={bodyId}
                onClick={() => setOpenItineraryState({ slug, dayNumber: isOpen ? null : dayNumber })}
              >
                <span className="package-itinerary-day">DAY {dayNumber}</span>
                <span className="package-itinerary-title">{title}</span>
                <ChevronDown className="package-itinerary-chevron" size={18} aria-hidden="true" />
              </button>
            </h3>
            <div className={`package-itinerary-body${photo ? ' has-photo' : ''}`} id={bodyId} hidden={!isOpen}>
              {photo && <img className="package-itinerary-photo" src={photo} alt={`Day ${dayNumber}: ${title}`} loading="lazy" />}
              <div className="package-itinerary-content">
                {day.description && <p>{day.description}</p>}
                {highlights.length > 0 && <ul className="package-itinerary-highlights">{highlights.map((highlight, highlightIndex) => <li key={`${highlightIndex}-${highlight}`}>{highlight}</li>)}</ul>}
                {(stay || meals) && <div className="package-itinerary-badges">
                  {stay && <span><BedDouble size={14} aria-hidden="true" />Overnight stay: {stay}</span>}
                  {meals && <span><Utensils size={14} aria-hidden="true" />Meals: {meals}</span>}
                </div>}
              </div>
            </div>
          </article>
        )
      })}
    </div>
  )

  return (
    <>
      <Header />
      <main className="package-detail-page">
        <section className="package-detail-hero" style={{ '--detail-image': heroBackground }}>
          <div className="container package-detail-hero-content">
            <span className="eyebrow light">{destinationNamesLabel}{item.category ? ` · ${item.category}` : ''}</span>
            <h1>{item.name}</h1>
            {item.shortDescription && <DescriptionContent value={item.shortDescription} listClassName="package-hero-bullets" />}
            <div className="package-hero-facts">
              <span><CalendarDays size={16} aria-hidden="true" />{durationLabel}</span>
            </div>
            <div className="package-hero-actions">
              <GoogleRatingBadge />
              <Link className="button package-hero-cta" to="/contact" state={{ enquiry: enquiryState }}>Enquire now <ArrowRight size={16} /></Link>
            </div>
          </div>
        </section>
        {item.galleryImages.length > 0 && <section className="section package-gallery-section"><div className="container"><SectionHeading eyebrow="IN PICTURES" title={<>Journey <em>Gallery</em></>} /><div className="package-detail-gallery">{item.galleryImages.map((photo) => <img key={photo.cloudinary_public_id || photo.secure_url} src={optimizeCloudinaryUrl(photo.secure_url, 800)} alt={photo.alt_text || item.name} width="800" height="600" loading="lazy" decoding="async" />)}</div></div></section>}
        <nav className="package-section-jump" aria-label="Package sections">
          {hasItinerary && <a href="#plan">Plan</a>}
          {hasHotels && <a href="#hotels">Hotels</a>}
          {(item.inclusions.length > 0 || item.exclusions.length > 0) && <a href="#included">Included</a>}
          {item.departureType === 'fixed' && <a href="#dates">Dates</a>}
        </nav>
        <section className="section package-about-section">
          <div className="container package-overview-layout">
            <article className="package-about-copy">
              <span className="eyebrow">ABOUT THIS TRIP</span>
              <h2>About this trip</h2>
              <DescriptionContent value={item.detailedDescription || item.shortDescription} listClassName="package-description-bullets" />
              <ul className="package-journey-highlights" aria-label="Package highlights">
                {packageDestinations.length > 0 && (
                  <li>
                    <MapPin size={16} aria-hidden="true" />
                    <span>
                      <strong>{packageDestinations.length > 1 ? 'Destinations' : 'Destination'}</strong>
                      {destinationNamesLabel}
                    </span>
                  </li>
                )}
                {item.category && <li><Compass size={16} aria-hidden="true" /><span><strong>Category</strong>{item.category}</span></li>}
                {(item.durationDays || item.durationNights !== null) && <li><CalendarDays size={16} aria-hidden="true" /><span><strong>Duration</strong>{durationLabel}</span></li>}
                {item.route && <li><RouteIcon size={16} aria-hidden="true" /><span><strong>Route</strong>{item.route}</span></li>}
                {item.startingLocations && <li><TrainFront size={16} aria-hidden="true" /><span><strong>Starting locations</strong>{item.startingLocations}</span></li>}
              </ul>
              {packageDestinations.some((dest) => dest.slug) && (
                <div className="package-destination-pills" aria-label="Explore linked destinations">
                  {packageDestinations.filter((dest) => dest.slug).map((dest) => (
                    <Link className="package-destination-pill" key={dest.slug} to={`/destinations/${dest.slug}`}>
                      <MapPin size={13} aria-hidden="true" />
                      <span>Explore {dest.name}</span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </Link>
                  ))}
                </div>
              )}
            </article>
            <aside className="package-price-card" aria-label="Package pricing">
              {!callForPrice && <span className="package-price-label">Starting from</span>}
              <strong className={`package-price${callForPrice ? ' call-for-price' : ''}`}>{startingPrice}</strong>
              <div className="package-price-facts">
                <span><small>Duration</small>{durationLabel}</span>
                {showPriceBasis && <span><small>Price basis</small>{item.priceBasis}</span>}
              </div>
              <Link className="button" to="/contact" state={{ enquiry: enquiryState }}>Enquire now <ArrowRight size={16} /></Link>
              {item.itineraryPdfUrl && (
                <a
                  className="button package-pdf-button"
                  href={item.itineraryPdfUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  download
                >
                  <Download size={16} aria-hidden="true" />
                  Download Itinerary (PDF)
                </a>
              )}
              {pricingTerms.length > 0 && <article className="package-pricing-terms">
                <span className="eyebrow">PRICING &amp; BOOKING TERMS</span>
                <ul>{pricingTerms.map((term, index) => <li key={`${term}-${index}`}>{term}</li>)}</ul>
              </article>}
            </aside>
          </div>
        </section>
        {item.departureType === 'fixed' && (
          <section className="section upcoming-departures-section" id="dates">
            <div className="container">
              <SectionHeading eyebrow="SCHEDULED JOURNEYS" title={<>Upcoming <em>Departures</em></>} />
              {item.upcomingDepartures.length
                ? (
                  <div className="upcoming-departures-layout">
                    <DepartureCalendar
                      key={item.id}
                      batches={item.upcomingDepartures}
                      packagePrice={item.price}
                      priceBasis={item.priceBasis}
                      durationDays={item.durationDays}
                      durationNights={item.durationNights}
                      enquiryState={enquiryState}
                    />
                  </div>
                )
                : <div className="no-upcoming-departures">
                  <p>New departure dates will be announced soon. Contact us for upcoming schedules.</p>
                  <Link className="button" to="/contact" state={{ enquiry: enquiryState }}>General enquiry <ArrowRight size={15} /></Link>
                </div>}
            </div>
          </section>
        )}
        {hasTrainTimings && (
          <section className="section package-train-timings-section">
            <div className="container">
              <SectionHeading eyebrow="RAIL JOURNEY" title={<>Train <em>Timings</em></>} />
              {trainTimings.length > 0
                ? <div className="package-train-table-scroll" tabIndex="0" aria-label="Train timings table; scroll horizontally to view all columns">
                  <table className="package-train-table">
                    <thead><tr>
                      <th scope="col">Train No.</th>
                      <th scope="col">Train Name</th>
                      <th scope="col">From</th>
                      <th scope="col">To</th>
                      <th scope="col">Departure</th>
                      <th scope="col">Arrival</th>
                      <th scope="col">Day</th>
                    </tr></thead>
                    <tbody>{trainTimings.map((timing, index) => (
                      <tr key={`${timing.trainNo}-${timing.day}-${index}`}>
                        <td>{timing.trainNo || '—'}</td>
                        <td>{timing.trainName || '—'}</td>
                        <td>{timing.from || '—'}</td>
                        <td>{timing.to || '—'}</td>
                        <td>{timing.departure || '—'}</td>
                        <td>{timing.arrival || '—'}</td>
                        <td>{timing.day || '—'}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
                : <div className="package-train-legacy">{legacyTrainTimings}</div>}
            </div>
          </section>
        )}
        {hasItinerary && (
          <section className="section package-itinerary-section" id="plan">
            <div className={`container package-plan-layout${hasPlanAside ? '' : ' is-single'}`}>
              <div className="package-plan-main">
                <SectionHeading eyebrow="THE JOURNEY" title={<>Day <em>Plan</em></>} />
                {itineraryList}
              </div>
              {hasPlanAside && (
                <aside className="package-plan-aside" id="included" aria-label="What's included and not included">
                  {inclusionsMarkup}
                </aside>
              )}
            </div>
          </section>
        )}
        {hasHotels && (
          <section className="section package-notes-section package-hotels-section" id="hotels">
            <div className="container">
              <span className="eyebrow">STAYS &amp; ACCOMMODATION</span>
              <h2 className="package-hotels-title">Hotel Options</h2>
              {hotelCards.length > 0
                ? <div className="package-hotel-grid">{hotelCards.map((hotel, index) => {
                  const mapUrl = safeHotelMapUrl(hotel.mapUrl)
                  const title = hotel.name || hotel.city || `Hotel option ${index + 1}`
                  return (
                    <article className="package-hotel-card" key={hotel.id || `${hotel.sortOrder}-${index}`}>
                      {hotel.imageUrl && (
                        <div className="package-hotel-photo-wrap">
                          <img src={hotel.imageUrl} alt={`${title} room`} loading="lazy" decoding="async" />
                          {hotel.nights && <span className="package-hotel-nights">{hotel.nights}</span>}
                          {hotel.isOrSimilar && <span className="package-hotel-similar-room">Similar room shown</span>}
                        </div>
                      )}
                      <div className="package-hotel-card-body">
                        {!hotel.imageUrl && hotel.nights && <span className="package-hotel-nights standalone">{hotel.nights}</span>}
                        {(hotel.city || hotel.dayLabel) && <div className="package-hotel-meta">
                          {hotel.city && <span>{hotel.city}</span>}
                          {hotel.dayLabel && <span>{hotel.dayLabel}</span>}
                        </div>}
                        {hotel.name && <h3>{hotel.name}{hotel.isOrSimilar && <span>or similar</span>}</h3>}
                        {hotel.category && <small className="package-hotel-category">{hotel.category}</small>}
                        {hotel.meals && <p className="package-hotel-meals"><Utensils size={15} aria-hidden="true" />Meals: {hotel.meals}</p>}
                        {mapUrl && <a className="package-hotel-map-link" href={mapUrl} target="_blank" rel="noopener noreferrer">View on map <ArrowRight size={14} aria-hidden="true" /></a>}
                      </div>
                    </article>
                  )
                })}</div>
                : <div className="package-notes-card">
                  <ul className="package-hotel-options">
                    {hotelOptions.map((option, index) => (
                      <li key={`${option.label}-${index}`}>
                        {option.url ? (
                          <a href={option.url} target="_blank" rel="noopener noreferrer">
                            {option.label}
                            <span className="package-hotel-link-arrow" aria-hidden="true">↗</span>
                          </a>
                        ) : option.label}
                      </li>
                    ))}
                  </ul>
                </div>}
            </div>
          </section>
        )}
        {!hasItinerary && hasInclusionsOrExclusions && (
          <section className="section package-inclusions-section" id="included">
            <div className="container">{inclusionsMarkup}</div>
          </section>
        )}
        {hasTravelNotes && (
          <section className="section package-travel-notes-section">
            <div className="container">{travelNotesMarkup}</div>
          </section>
        )}
        {currentSimilarTrips && <section className="section similar-trips-section">
          <div className="container">
            <SectionHeading eyebrow="KEEP EXPLORING" title={<>Similar <em>Trips</em></>} />
            {similarTripsError
              ? <p className="empty-content" role="status">Similar trips are temporarily unavailable.</p>
              : similarPackages.length
                ? <div className="catalog-grid">{similarPackages.map((trip) => <PackageCard key={trip.id} item={trip} />)}</div>
                : <p className="empty-content" role="status">No similar trips are available right now.</p>}
          </div>
        </section>}
      </main>
      <Footer />
    </>
  )
}

function destinationNameToSlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
}

function DestinationsPage() {
  const [publishedDestinations, setPublishedDestinations] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    getPublishedDestinations()
      .then((items) => {
        if (active) setPublishedDestinations(items)
      })
      .catch(() => {
        if (active) {
          setPublishedDestinations([])
          setError('Published destinations could not be loaded.')
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [attempt])

  function retry() {
    setLoading(true)
    setError('')
    setAttempt((value) => value + 1)
  }

  return (
    <>
      <Header />
      <main className="catalog-page">
        <section className="catalog-hero"><div className="container"><span className="eyebrow">DISCOVER INDIA</span><h1>Where Will You <em>Go Next?</em></h1><p>Explore destinations selected for landscapes, culture and unforgettable journeys.</p></div></section>
        <section className="section catalog-section"><div className="container">
          {loading ? <p className="empty-content" role="status">Loading published destinations…</p>
            : error ? <p className="empty-content" role="alert">{error} <button type="button" className="text-link" onClick={retry}>Retry</button></p>
              : publishedDestinations.length ? <div className="destination-list-grid">{publishedDestinations.map((item) => <DestinationCard item={item} explore key={item.id} />)}</div>
                : <p className="empty-content" role="status">No published destinations are currently available.</p>}
        </div></section>
      </main>
      <Footer />
    </>
  )
}

function DestinationDetailPage() {
  const { slug } = useParams()
  const [destination, setDestination] = useState(null)
  const [matchingPackages, setMatchingPackages] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [loadedSlug, setLoadedSlug] = useState('')

  useEffect(() => {
    let active = true
    async function loadDestination() {
      try {
        const record = await getDestinationBySlug(slug)
        if (!active) return
        setError('')
        setDestination(record)
        if (!record) {
          setMatchingPackages([])
          return
        }
        setMatchingPackages(await getPackagesByDestination(record.id))
      } catch {
        if (active) {
          setDestination(null)
          setMatchingPackages([])
          setError('Destination details could not be loaded.')
        }
      } finally {
        if (active) {
          setLoadedSlug(slug)
          setLoading(false)
        }
      }
    }
    void loadDestination()
    return () => { active = false }
  }, [slug, attempt])

  useEffect(() => {
    if (!destination || destination.slug !== slug || loadedSlug !== slug || loading || error) return
    const fallback = destinationImageFallbacks.find((entry) => entry.name.toLocaleLowerCase() === destination.name.toLocaleLowerCase())
    updatePageMetadata({
      title: `${destination.name} | Destinations | TRAMPER India`,
      description: destination.description || fallback?.tagline || `Explore travel packages and journeys in ${destination.name} with TRAMPER India.`,
      image: destination.image || fallback?.image || DEFAULT_HERO_IMAGE_URL,
      url: window.location.href,
    })
  }, [destination, error, loadedSlug, loading, slug])

  function retry() {
    setLoading(true)
    setError('')
    setAttempt((value) => value + 1)
  }

  if (loading || loadedSlug !== slug) {
    return <PublicStatusPage eyebrow="DISCOVER INDIA" title="Loading destination" copy="Fetching published destination details…" loading />
  }
  if (error) {
    return <PublicStatusPage eyebrow="DISCOVER INDIA" title="Destination unavailable" copy={error} role="alert" onRetry={retry} />
  }
  if (!destination) return <StarterPage eyebrow="404" title="Destination not found" copy="This destination is unavailable or the link may be incorrect." />

  const fallback = destinationImageFallbacks.find((item) => item.name.toLocaleLowerCase() === destination.name.toLocaleLowerCase())
  const image = destination.image || fallback?.image
  const heroBackground = image ? `url("${image}")` : 'linear-gradient(135deg, #6d5948, #241a13)'
  return (
    <>
      <Header />
      <main>
        <section className="destination-detail-hero" style={{ '--destination-image': heroBackground }}><div className="container"><span className="eyebrow light">{destination.region || fallback?.region}</span><h1>{destination.name}</h1>{(destination.description || fallback?.tagline) && <p>{destination.description || fallback?.tagline}</p>}</div></section>
        <section className="section catalog-section"><div className="container"><SectionHeading eyebrow="TRAMPER JOURNEYS" title={<>Packages in <em>{destination.name}</em></>} />{matchingPackages.length ? <div className="catalog-grid">{matchingPackages.map((item) => <PackageCard key={item.id} item={item} />)}</div> : <p className="empty-content" role="status">No published packages are available for {destination.name} yet.</p>}</div></section>
      </main>
      <Footer />
    </>
  )
}

function GalleryPage() {
  const { images, loading, error, reload } = usePublicGalleryImages()
  const [lightboxIndex, setLightboxIndex] = useState(null)
  const closeButtonRef = useRef(null)
  const touchStartRef = useRef(null)

  useEffect(() => {
    if (lightboxIndex === null) return undefined
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeButtonRef.current?.focus()
    function onKeyDown(event) {
      if (event.key === 'Escape') setLightboxIndex(null)
      if (event.key === 'ArrowRight') setLightboxIndex((index) => (index + 1) % images.length)
      if (event.key === 'ArrowLeft') setLightboxIndex((index) => (index - 1 + images.length) % images.length)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [images.length, lightboxIndex])

  return (
    <>
      <Header />
      <main>
        <section className="section gallery-page-section">
          <div className="container">
            <SectionHeading eyebrow="FIELD NOTES" title={<>Moments Worth <em>Exploring</em></>} copy="A collection of journeys and moments from the TRAMPER India community." />
            {loading ? <p className="empty-content" role="status">Loading published Gallery images…</p>
              : error ? <div className="gallery-page-error" role="alert"><p>Gallery images are temporarily unavailable.</p><button className="button button-dark" type="button" onClick={() => void reload()}>Try again</button></div>
                : images.length ? <div className="public-gallery-grid">{images.map((image, index) => <button className="public-gallery-item" type="button" key={image.id} onClick={() => setLightboxIndex(index)} aria-label={`Open ${image.alt_text}`}><img src={optimizeCloudinaryUrl(image.secure_url, 800)} alt={image.alt_text} loading="lazy" />{(image.title || image.caption) && <span><strong>{image.title}</strong>{image.caption && <small>{image.caption}</small>}</span>}</button>)}</div>
                  : <p className="empty-content" role="status">No published Gallery images yet. Please check back soon.</p>}
          </div>
          {lightboxIndex !== null && images[lightboxIndex] && <div className="lightbox" role="dialog" aria-modal="true" aria-label="Travel image viewer">
            <button className="lightbox-backdrop" aria-label="Close image viewer" onClick={() => setLightboxIndex(null)} />
            <button ref={closeButtonRef} className="lightbox-close" type="button" onClick={() => setLightboxIndex(null)} aria-label="Close"><X size={22} /></button>
            <button className="lightbox-arrow lightbox-prev" type="button" onClick={() => setLightboxIndex((lightboxIndex - 1 + images.length) % images.length)} aria-label="Previous image"><ChevronLeft size={24} /></button>
            <div
              className="gallery-lightbox-content"
              onTouchStart={(event) => {
                const touch = event.changedTouches[0]
                touchStartRef.current = { x: touch.clientX, y: touch.clientY }
              }}
              onTouchEnd={(event) => {
                if (!touchStartRef.current) return
                const deltaX = event.changedTouches[0].clientX - touchStartRef.current.x
                const deltaY = event.changedTouches[0].clientY - touchStartRef.current.y
                touchStartRef.current = null
                if (Math.abs(deltaX) > 50 && Math.abs(deltaX) > Math.abs(deltaY)) {
                  setLightboxIndex((index) => (index + (deltaX < 0 ? 1 : -1) + images.length) % images.length)
                } else if (deltaY > 75 && Math.abs(deltaY) > Math.abs(deltaX)) {
                  setLightboxIndex(null)
                }
              }}
            >
              <img src={images[lightboxIndex].secure_url} alt={images[lightboxIndex].alt_text} />
              <div className="gallery-lightbox-caption">
                {images[lightboxIndex].title && <strong>{images[lightboxIndex].title}</strong>}
                <span>{images[lightboxIndex].caption || images[lightboxIndex].alt_text}</span>
              </div>
            </div>
            <button className="lightbox-arrow lightbox-next" type="button" onClick={() => setLightboxIndex((lightboxIndex + 1) % images.length)} aria-label="Next image"><ChevronRight size={24} /></button>
          </div>}
        </section>
      </main>
      <Footer />
    </>
  )
}

function PrivacyNoticePage() {
  return (
    <>
      <Header />
      <main>
        <section className="section privacy-notice-section">
          <div className="container">
            <article className="privacy-notice-content">
              <span className="eyebrow">TRAMPER INDIA</span>
              <h1>Privacy Notice</h1>
              <p><strong>Effective Date:</strong> 23 December 2026</p>

              <section aria-labelledby="privacy-operator-heading">
                <h2 id="privacy-operator-heading">Operator and Contact</h2>
                <p>
                  TRAMPER India, PNTC Building, E-405, Times Of India Press Rd, Satellite, Ahmedabad,
                  Gujarat 380015, India.
                </p>
                <p>
                  Email: <a href="mailto:tramperahmedabad@gmail.com">tramperahmedabad@gmail.com</a>
                  {' '}| Phone: <a href="tel:+919016136421">+91 90161 36421</a> /{' '}
                  <a href="tel:+916355505991">+91 63555 05991</a>
                </p>
              </section>

              <section aria-labelledby="privacy-collection-heading">
                <h2 id="privacy-collection-heading">Information Collected</h2>
                <p>
                  When you submit an enquiry, we collect your name, mobile number, email, selected package
                  or departure, expected travel date, number of travellers, and message.
                </p>
              </section>

              <section aria-labelledby="privacy-use-heading">
                <h2 id="privacy-use-heading">How We Use It</h2>
                <p>
                  Your details are used solely to contact you about your travel enquiry, share package
                  quotes, and help plan your trip. We do not sell or share your personal information for
                  third-party marketing.
                </p>
              </section>

              <section aria-labelledby="privacy-choices-heading">
                <h2 id="privacy-choices-heading">Your Choices</h2>
                <p>
                  You can contact us anytime at <a href="mailto:tramperahmedabad@gmail.com">tramperahmedabad@gmail.com</a>
                  {' '}or via <a href="tel:+919016136421">+91 90161 36421</a> /{' '}
                  <a href="tel:+916355505991">+91 63555 05991</a> to update or delete your enquiry details.
                </p>
              </section>
            </article>
          </div>
        </section>
      </main>
      <Footer />
    </>
  )
}

function AppRoutes() {
  const [packageAction, setPackageAction] = useState(null)
  return <PackageActionContext.Provider value={setPackageAction}>
    <PageMetadata />
    <Routes>
    <Route path="/admin/*" element={<Suspense fallback={<main className="admin-loading" role="status">Loading admin…</main>}><AdminApp /></Suspense>} />
    <Route path="/" element={<Home />} />
    <Route path="/packages" element={<PackagesPage />} />
    <Route path="/packages/:slug" element={<PackageDetailsPage />} />
    <Route path="/destinations" element={<DestinationsPage />} />
    <Route path="/destinations/:slug" element={<DestinationDetailPage />} />
    <Route path="/about" element={<Navigate to="/#about" replace />} />
    <Route path="/gallery" element={<GalleryPage />} />
    <Route path="/contact" element={<ContactPage />} />
    <Route path="/privacy" element={<PrivacyNoticePage />} />
    <Route path="/terms" element={<StarterPage eyebrow="TRAMPER INDIA" title="Terms and conditions" copy="Terms content will be supplied before launch." />} />
    <Route path="*" element={<StarterPage eyebrow="404" title="That trail ends here" copy="The page you are looking for could not be found." />} />
    </Routes>
    <MobileActionBar packageAction={packageAction} />
  </PackageActionContext.Provider>
}

function App() {
  return <BrowserRouter><PublicCompanySettingsProvider><AppRoutes /></PublicCompanySettingsProvider></BrowserRouter>
}

export default App
