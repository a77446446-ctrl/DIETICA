import React from 'react'
import { InterfaceIcon, isInterfaceIcon, type InterfaceIconName } from './InterfaceIcon'

export type KaloriumIconName =
  | InterfaceIconName
  | 'ananas'
  | 'apelsin'
  | 'apelsinovyy-sok'
  | 'arahis'
  | 'arbuz'
  | 'assorti-yagod'
  | 'avokado'
  | 'babka-kartofelnaya'
  | 'banan'
  | 'bludo'
  | 'burger'
  | 'chay'
  | 'chereshnya-vishnya'
  | 'dynya'
  | 'ekler'
  | 'energetik'
  | 'finiki-sushenye'
  | 'fistashki'
  | 'funduk'
  | 'golubika-chernika-smorodina'
  | 'grechka-otvarnaya'
  | 'griby'
  | 'gril-myaso'
  | 'grusha'
  | 'halva'
  | 'hleb'
  | 'hleb-rzhanoy-borodinskiy'
  | 'kakao'
  | 'kalorium'
  | 'kasha'
  | 'kedrovye-orehi'
  | 'keshyu'
  | 'kisel'
  | 'klab-sendvich'
  | 'klubnika-svezhaya'
  | 'klyukva-brusnika-oblepiha'
  | 'kola'
  | 'kola-bez-sahara'
  | 'kolbasa-sosiski'
  | 'korn-dog'
  | 'krevetki'
  | 'kuraga-chernosliv-izyum'
  | 'kuritsa'
  | 'kvas'
  | 'kyunefe'
  | 'latte'
  | 'limon-laym'
  | 'lukovye-koltsa'
  | 'machanka'
  | 'makarony'
  | 'malina-ezhevika'
  | 'marmelad'
  | 'matcha-latte'
  | 'med'
  | 'molochnyy-kokteyl'
  | 'moloko-kefir'
  | 'morozhenoe-eskimo'
  | 'mors'
  | 'ovoshchnaya-narezka'
  | 'pankeiki'
  | 'pastila'
  | 'pechene-pryanik'
  | 'pelmeni'
  | 'persik'
  | 'pivo'
  | 'pizza'
  | 'plombir-v-stakanchike'
  | 'plov-ris'
  | 'ponchik'
  | 'proteinovyy-kokteyl'
  | 'raf-kofe'
  | 'rahat-lukum'
  | 'ryba'
  | 'sahar-pesok'
  | 'salat'
  | 'semechki'
  | 'semena-chia-lna'
  | 'shaurma'
  | 'shokolad'
  | 'smesh-burger'
  | 'smuzi'
  | 'sorbet'
  | 'sous'
  | 'sup'
  | 'sushi-rolly'
  | 'syr'
  | 'syr-motsarella'
  | 'syrnye-palochki'
  | 'tomat-i-perets'
  | 'tort-napoleon'
  | 'tvorog-yogurt'
  | 'vinograd'
  | 'yabloko-svezhee'
  | 'yaichnitsa'
  | 'zefir'
  | 'zharenaya-kartoshka'

interface KaloriumIconProps {
  name: KaloriumIconName
  className?: string
  alt?: string
  variant?: 'default' | 'on-accent' | 'favorite-active' | 'muted'
}

export const KaloriumIcon: React.FC<KaloriumIconProps> = ({
  name,
  className = 'w-5 h-5',
  alt = '',
  variant = 'default',
}) => {
  const variantClass =
    variant === 'on-accent'
      ? 'on-accent'
      : variant === 'favorite-active'
        ? 'is-fav'
        : variant === 'muted'
          ? 'is-muted'
          : ''
  if (isInterfaceIcon(name)) {
    return <InterfaceIcon name={name} alt={alt} className={`inline-block shrink-0 select-none ${variantClass} ${className}`} />
  }
  return (
    <img
      src={name === 'kalorium' ? '/logo.png' : `/icons/${name}.svg`}
      alt={alt}
      aria-hidden={alt === '' ? true : undefined}
      draggable={false}
      className={`kal-icon inline-block shrink-0 object-contain select-none ${variantClass} ${className}`}
    />
  )
}

export const KaloriumLogo: React.FC<{ className?: string }> = ({ className = 'w-11 h-11' }) => (
  <KaloriumIcon name="kalorium" className={className} />
)

export const KaloriumScaleIcon: React.FC<{ className?: string }> = ({ className = 'w-7 h-7' }) => (
  <KaloriumIcon name="ves" className={className} />
)

export const KaloriumDropIcon: React.FC<{ className?: string }> = ({ className = 'w-7 h-7' }) => (
  <KaloriumIcon name="voda" className={className} />
)

export const KaloriumFlameIcon: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <KaloriumIcon name="rekomendatsii-bzhu" className={className} />
)

export const KaloriumBarcodeIcon: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <KaloriumIcon name="shtrihkod" className={className} />
)
