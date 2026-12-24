function optimizeCloudinaryAssetUrl(url, resourceType, transformation) {
  if (typeof url !== 'string' || !url) return url

  let parsedUrl
  try {
    parsedUrl = new URL(url)
  } catch {
    return url
  }

  if (parsedUrl.hostname !== 'res.cloudinary.com') return url

  const uploadPath = `/${resourceType}/upload/`
  const uploadIndex = parsedUrl.pathname.indexOf(uploadPath)
  if (uploadIndex === -1) return url

  const transformationIndex = uploadIndex + uploadPath.length
  const firstPathSegment = parsedUrl.pathname.slice(transformationIndex).split('/')[0]
  if (/^(?:a|ar|b|bo|br|c|cs|d|dn|du|e|f|fl|fps|g|h|if|ki|l|o|pg|q|r|so|sp|t|u|vc|vs|w|x|y|z)_/.test(firstPathSegment)) {
    return url
  }

  parsedUrl.pathname = `${parsedUrl.pathname.slice(0, transformationIndex)}${transformation}/${parsedUrl.pathname.slice(transformationIndex)}`
  return parsedUrl.toString()
}

export function optimizeCloudinaryUrl(url, width = 1200) {
  return optimizeCloudinaryAssetUrl(url, 'image', `f_auto,q_auto,w_${width}`)
}

export function optimizeCloudinaryVideoUrl(url, width = 1280) {
  return optimizeCloudinaryAssetUrl(url, 'video', `q_auto:eco,w_${width},vc_auto`)
}
