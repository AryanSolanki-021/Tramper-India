import { useCallback, useEffect, useState } from 'react'
import { fetchPublicGalleryImages, publicGalleryErrorMessage } from '../services/publicGalleryService'

export function usePublicGalleryImages() {
  const [images, setImages] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const loadImages = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setImages(await fetchPublicGalleryImages())
    } catch (loadError) {
      setError(publicGalleryErrorMessage(loadError))
      setImages([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    async function load() {
      setLoading(true)
      setError('')
      try {
        const result = await fetchPublicGalleryImages()
        if (active) setImages(result)
      } catch (loadError) {
        if (active) {
          setError(publicGalleryErrorMessage(loadError))
          setImages([])
        }
      } finally {
        if (active) setLoading(false)
      }
    }
    void load()
    return () => { active = false }
  }, [])

  return { images, loading, error, reload: loadImages }
}
