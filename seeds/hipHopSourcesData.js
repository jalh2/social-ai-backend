const TOP_50_HIPHOP_SOURCES = [
  // A. Major Hip-Hop Publications & News Blogs (15)
  {
    name: 'Complex',
    slug: 'complex',
    category: 'publications',
    weight: 1.3,
    handles: { x: 'Complex', instagram: 'complex', tiktok: 'complex', facebook: 'complex', youtube: 'Complex', domain: 'complex.com', rssUrl: '' }
  },
  {
    name: 'XXL Magazine',
    slug: 'xxl-magazine',
    category: 'publications',
    weight: 1.3,
    handles: { x: 'XXL', instagram: 'xxl', tiktok: 'xxlmagazine', facebook: 'xxlmag', youtube: 'XXLMagazine', domain: 'xxlmag.com', rssUrl: 'https://www.xxlmag.com/feed/' }
  },
  {
    name: 'HipHopDX',
    slug: 'hiphopdx',
    category: 'publications',
    weight: 1.3,
    handles: { x: 'HipHopDX', instagram: 'hiphopdx', tiktok: 'hiphopdx', facebook: 'HipHopDX', youtube: 'HipHopDX', domain: 'hiphopdx.com', rssUrl: 'https://hiphopdx.com/rss/news.xml' }
  },
  {
    name: 'HotNewHipHop (HNHH)',
    slug: 'hotnewhiphop',
    category: 'publications',
    weight: 1.25,
    handles: { x: 'HotNewHipHop', instagram: 'hotnewhiphop', tiktok: 'hotnewhiphop', facebook: 'RealHotNewHipHop', youtube: 'HNHH', domain: 'hotnewhiphop.com', rssUrl: '' }
  },
  {
    name: 'The Source',
    slug: 'the-source',
    category: 'publications',
    weight: 1.15,
    handles: { x: 'TheSource', instagram: 'thesource', tiktok: 'thesourcemagazine', facebook: 'thesourcemagazine', youtube: 'TheSourceTV', domain: 'thesource.com', rssUrl: 'https://thesource.com/feed/' }
  },
  {
    name: 'VIBE',
    slug: 'vibe',
    category: 'publications',
    weight: 1.2,
    handles: { x: 'VibeMagazine', instagram: 'vibe', tiktok: 'vibemagazine', facebook: 'vibe', youtube: 'user/vibemedia', domain: 'vibe.com', rssUrl: 'https://www.vibe.com/feed/' }
  },
  {
    name: 'Rap-Up',
    slug: 'rap-up',
    category: 'publications',
    weight: 1.15,
    handles: { x: 'RapUp', instagram: 'rapup', tiktok: 'rapup', facebook: 'rapup', youtube: 'RapUpTV', domain: 'rap-up.com', rssUrl: 'https://www.rap-up.com/feed/' }
  },
  {
    name: 'AllHipHop',
    slug: 'allhiphop',
    category: 'publications',
    weight: 1.15,
    handles: { x: 'allhiphopcom', instagram: 'allhiphopcom', tiktok: 'allhiphopcom', facebook: 'allhiphop', youtube: 'AllHipHopTV', domain: 'allhiphop.com', rssUrl: 'https://allhiphop.com/feed/' }
  },
  {
    name: '2DopeBoyz',
    slug: '2dopeboyz',
    category: 'publications',
    weight: 1.05,
    handles: { x: '2DopeBoyz', instagram: '2dopeboyz', tiktok: '', facebook: '2dopeboyz', youtube: '', domain: '2dopeboyz.com', rssUrl: 'https://2dopeboyz.com/feed/' }
  },
  {
    name: 'Pitchfork (Rap)',
    slug: 'pitchfork',
    category: 'publications',
    weight: 1.2,
    handles: { x: 'pitchfork', instagram: 'pitchfork', tiktok: 'pitchfork', facebook: 'Pitchfork', youtube: 'Pitchfork', domain: 'pitchfork.com', rssUrl: 'https://pitchfork.com/feed/feed-news/rss' }
  },
  {
    name: 'Billboard Hip-Hop',
    slug: 'billboard-hip-hop',
    category: 'publications',
    weight: 1.3,
    handles: { x: 'billboardhiphop', instagram: 'billboardhiphop', tiktok: 'billboard', facebook: 'Billboard', youtube: 'Billboard', domain: 'billboard.com', rssUrl: 'https://www.billboard.com/c/music/rb-hip-hop/feed/' }
  },
  {
    name: 'Rolling Stone (Hip-Hop)',
    slug: 'rolling-stone',
    category: 'publications',
    weight: 1.2,
    handles: { x: 'RollingStone', instagram: 'rollingstone', tiktok: 'rollingstone', facebook: 'RollingStone', youtube: 'RollingStone', domain: 'rollingstone.com', rssUrl: '' }
  },
  {
    name: 'Uproxx Hip-Hop',
    slug: 'uproxx-hip-hop',
    category: 'publications',
    weight: 1.15,
    handles: { x: 'UPROXXMusic', instagram: 'uproxxmusic', tiktok: 'uproxx', facebook: 'UPROXX', youtube: 'UPROXX', domain: 'uproxx.com', rssUrl: 'https://uproxx.com/music/feed/' }
  },
  {
    name: 'Okayplayer',
    slug: 'okayplayer',
    category: 'publications',
    weight: 1.15,
    handles: { x: 'okayplayer', instagram: 'okayplayer', tiktok: 'okayplayer_', facebook: 'okayplayer', youtube: 'okayplayer', domain: 'okayplayer.com', rssUrl: '' }
  },
  {
    name: 'Lyrical Lemonade',
    slug: 'lyrical-lemonade',
    category: 'publications',
    weight: 1.15,
    handles: { x: 'lyricalemonade', instagram: 'lyricalemonade', tiktok: 'lyricalemonade', facebook: 'lyricallemonade', youtube: 'UCtylTUUVIGY_i5afsQYeBZA', domain: 'lyricallemonade.com', rssUrl: '' }
  },

  // B. Top Hip-Hop Podcasts, Radio & Interview Shows (15)
  {
    name: 'The Breakfast Club',
    slug: 'the-breakfast-club',
    category: 'podcasts',
    weight: 1.3,
    handles: { x: 'breakfastclubam', instagram: 'breakfastclubam', tiktok: 'breakfastclubam', facebook: 'breakfastclubam', youtube: 'BreakfastClubPower1051FM', domain: '', rssUrl: '' }
  },
  {
    name: 'The Joe Budden Podcast',
    slug: 'joe-budden-podcast',
    category: 'podcasts',
    weight: 1.3,
    handles: { x: 'JoeBuddenPod', instagram: 'joebudden', tiktok: 'joebudden', facebook: 'JoeBudden', youtube: 'JoeBuddenTV', domain: '', rssUrl: '' }
  },
  {
    name: 'Drink Champs',
    slug: 'drink-champs',
    category: 'podcasts',
    weight: 1.25,
    handles: { x: 'DrinkChamps', instagram: 'drinkchamps', tiktok: 'drinkchamps', facebook: 'drinkchamps', youtube: 'DrinkChamps', domain: '', rssUrl: '' }
  },
  {
    name: 'Million Dollaz Worth of Game',
    slug: 'million-dollaz-worth-of-game',
    category: 'podcasts',
    weight: 1.2,
    handles: { x: 'mworthofgame', instagram: 'mworthofgame', tiktok: 'mworthofgame', facebook: 'mworthofgame', youtube: 'MillionDollazWorthOfGame', domain: '', rssUrl: '' }
  },
  {
    name: 'No Jumper',
    slug: 'no-jumper',
    category: 'podcasts',
    weight: 1.25,
    handles: { x: 'nojumper', instagram: 'nojumper', tiktok: 'nojumper', facebook: 'nojumper', youtube: 'NoJumper', domain: '', rssUrl: '' }
  },
  {
    name: 'VladTV',
    slug: 'vladtv',
    category: 'podcasts',
    weight: 1.25,
    handles: { x: 'djvlad', instagram: 'vladtv', tiktok: 'vladtv', facebook: 'vladtv', youtube: 'djvlad', domain: 'vladtv.com', rssUrl: '' }
  },
  {
    name: 'Club Shay Shay',
    slug: 'club-shay-shay',
    category: 'podcasts',
    weight: 1.25,
    handles: { x: 'ClubShayShay', instagram: 'clubshayshay', tiktok: 'clubshayshay', facebook: 'ClubShayShay', youtube: 'ClubShayShay', domain: '', rssUrl: '' }
  },
  {
    name: 'Bootleg Kev Podcast',
    slug: 'bootleg-kev',
    category: 'podcasts',
    weight: 1.15,
    handles: { x: 'BootlegKev', instagram: 'bootlegkev', tiktok: 'bootlegkev', facebook: 'BootlegKev', youtube: 'BootlegKev', domain: '', rssUrl: '' }
  },
  {
    name: 'Big Boy TV',
    slug: 'big-boy-tv',
    category: 'podcasts',
    weight: 1.15,
    handles: { x: 'BigBoy', instagram: 'bigboy', tiktok: 'bigboytv', facebook: 'BigBoy', youtube: 'BigBoyTV', domain: '', rssUrl: '' }
  },
  {
    name: 'Hot 97',
    slug: 'hot-97',
    category: 'podcasts',
    weight: 1.2,
    handles: { x: 'HOT97', instagram: 'hot97', tiktok: 'hot97', facebook: 'HOT97OFFICIAL', youtube: 'HOT97', domain: 'hot97.com', rssUrl: '' }
  },
  {
    name: "Sway's Universe",
    slug: 'sways-universe',
    category: 'podcasts',
    weight: 1.15,
    handles: { x: 'SwaysUniverse', instagram: 'swaysuniverse', tiktok: 'swaysuniverse', facebook: 'SwaysUniverse', youtube: 'SWAYSUNIVERSE1', domain: '', rssUrl: '' }
  },
  {
    name: 'Math Hoffa / My Expert Opinion',
    slug: 'math-hoffa',
    category: 'podcasts',
    weight: 1.1,
    handles: { x: 'MathHoffa', instagram: 'math.hoffa', tiktok: 'math.hoffa', facebook: '', youtube: 'MathHoffa', domain: '', rssUrl: '' }
  },
  {
    name: 'Back On Figg',
    slug: 'back-on-figg',
    category: 'podcasts',
    weight: 1.1,
    handles: { x: 'BackOnFigg', instagram: 'backonfigg', tiktok: 'backonfigg', facebook: '', youtube: 'BACKONFIGGG', domain: '', rssUrl: '' }
  },
  {
    name: 'REVOLT / Caresha Please',
    slug: 'revolt-tv',
    category: 'podcasts',
    weight: 1.2,
    handles: { x: 'revolttv', instagram: 'revolttv', tiktok: 'revolttv', facebook: 'revolttv', youtube: 'REVOLT', domain: 'revolt.tv', rssUrl: '' }
  },
  {
    name: 'New Rory & MAL',
    slug: 'new-rory-and-mal',
    category: 'podcasts',
    weight: 1.15,
    handles: { x: 'NewRoryNMal', instagram: 'newrorynmal', tiktok: 'newrorynmal', facebook: '', youtube: 'newrorynmal', domain: '', rssUrl: '' }
  },

  // C. Viral Hip-Hop News, Commentary & Culture Pages (15)
  {
    name: 'DJ Akademiks',
    slug: 'dj-akademiks',
    category: 'culture',
    weight: 1.3,
    handles: { x: 'Akademiks', instagram: 'akademiks', tiktok: 'akademiks', facebook: 'DJAkademiks', youtube: 'KingAkademiks', domain: '', rssUrl: '' }
  },
  {
    name: 'The Shade Room',
    slug: 'the-shade-room',
    category: 'culture',
    weight: 1.25,
    handles: { x: 'TheShadeRoom', instagram: 'theshaderoom', tiktok: 'theshaderoom', facebook: 'TheShadeRoom', youtube: 'TheShadeRoom', domain: 'theshaderoom.com', rssUrl: '' }
  },
  {
    name: 'Say Cheese TV',
    slug: 'say-cheese-tv',
    category: 'culture',
    weight: 1.25,
    handles: { x: 'SaycheeseDGTL', instagram: 'saycheesetv', tiktok: 'saycheesetv', facebook: 'SayCheeseTV', youtube: 'SayCheeseTV', domain: '', rssUrl: '' }
  },
  {
    name: 'RapTV',
    slug: 'raptv',
    category: 'culture',
    weight: 1.3,
    handles: { x: 'Rap', instagram: 'rap', tiktok: 'rap', facebook: 'rap', youtube: 'RapTV', domain: '', rssUrl: '' }
  },
  {
    name: 'NFR Podcast',
    slug: 'nfr-podcast',
    category: 'culture',
    weight: 1.2,
    handles: { x: 'nfr_podcast', instagram: 'nfrpodcast', tiktok: 'nfrpodcast', facebook: '', youtube: 'NFRPodcast', domain: '', rssUrl: '' }
  },
  {
    name: 'Kurrco',
    slug: 'kurrco',
    category: 'culture',
    weight: 1.25,
    handles: { x: 'Kurrco', instagram: 'kurrco', tiktok: 'kurrco', facebook: '', youtube: '', domain: '', rssUrl: '' }
  },
  {
    name: 'Daily Loud',
    slug: 'daily-loud',
    category: 'culture',
    weight: 1.15,
    handles: { x: 'DailyLoud', instagram: 'dailyloud', tiktok: 'dailyloud', facebook: 'DailyLoud', youtube: '', domain: '', rssUrl: '' }
  },
  {
    name: 'My Mixtapez',
    slug: 'my-mixtapez',
    category: 'culture',
    weight: 1.15,
    handles: { x: 'mymixtapez', instagram: 'mymixtapez', tiktok: 'mymixtapez', facebook: 'MyMixtapez', youtube: 'MyMixtapez', domain: '', rssUrl: '' }
  },
  {
    name: 'WorldStarHipHop',
    slug: 'worldstarhiphop',
    category: 'culture',
    weight: 1.2,
    handles: { x: 'WORLDSTAR', instagram: 'worldstar', tiktok: 'worldstar', facebook: 'worldstarhiphop', youtube: 'WORLDSTARHIPHOP', domain: 'worldstarhiphop.com', rssUrl: '' }
  },
  {
    name: 'Baller Alert',
    slug: 'baller-alert',
    category: 'culture',
    weight: 1.1,
    handles: { x: 'balleralert', instagram: 'balleralert', tiktok: 'balleralert', facebook: 'balleralertcom', youtube: 'BallerAlertTV', domain: 'balleralert.com', rssUrl: '' }
  },
  {
    name: 'Hollywood Unlocked',
    slug: 'hollywood-unlocked',
    category: 'culture',
    weight: 1.1,
    handles: { x: 'HollywoodUnlckd', instagram: 'hollywoodunlocked', tiktok: 'hollywoodunlocked', facebook: 'hwoodunlocked', youtube: 'HollywoodUnlocked', domain: 'hollywoodunlocked.com', rssUrl: '' }
  },
  {
    name: 'The Neighborhood Talk',
    slug: 'the-neighborhood-talk',
    category: 'culture',
    weight: 1.15,
    handles: { x: 'TNHTalk', instagram: 'theneighborhoodtalk', tiktok: 'theneighborhoodtalk', facebook: 'TheNeighborhoodTalk', youtube: '', domain: '', rssUrl: '' }
  },
  {
    name: 'Our Generation Music',
    slug: 'our-generation-music',
    category: 'culture',
    weight: 1.15,
    handles: { x: 'OGMusicCo', instagram: 'ourgenerationmusic', tiktok: 'ourgenerationmusic', facebook: '', youtube: 'OurGenerationMusic', domain: 'ourgenerationmusic.com', rssUrl: '' }
  },
  {
    name: 'On The Radar Radio',
    slug: 'on-the-radar-radio',
    category: 'culture',
    weight: 1.15,
    handles: { x: 'OnTheRadarRadio', instagram: 'ontheradarradio', tiktok: 'ontheradarradio', facebook: '', youtube: 'OnTheRadarRadio', domain: '', rssUrl: '' }
  },
  {
    name: 'Trap Lore Ross',
    slug: 'trap-lore-ross',
    category: 'culture',
    weight: 1.1,
    handles: { x: 'TrapLoreRoss', instagram: 'traploreross', tiktok: 'traploreross', facebook: '', youtube: 'TrapLoreRoss', domain: '', rssUrl: '' }
  },

  // D. Charts, Data, Underground & Events (5)
  {
    name: 'Chart Data',
    slug: 'chart-data',
    category: 'charts',
    weight: 1.25,
    handles: { x: 'chartdata', instagram: 'chartdata', tiktok: '', facebook: '', youtube: '', domain: '', rssUrl: '' }
  },
  {
    name: 'Hip Hop All Day',
    slug: 'hip-hop-all-day',
    category: 'charts',
    weight: 1.15,
    handles: { x: 'HipHopAllDay_', instagram: 'hiphopallday', tiktok: '', facebook: '', youtube: '', domain: '', rssUrl: '' }
  },
  {
    name: 'Kollege Kidd',
    slug: 'kollege-kidd',
    category: 'charts',
    weight: 1.1,
    handles: { x: 'KollegeKidd', instagram: 'kollegekidd', tiktok: '', facebook: 'KollegeKidd', youtube: 'UC2fHWdNVLjBLLYCBuz3Qfgg', domain: 'kollegekidd.com', rssUrl: '' }
  },
  {
    name: 'Genius',
    slug: 'genius',
    category: 'charts',
    weight: 1.2,
    handles: { x: 'Genius', instagram: 'genius', tiktok: 'genius', facebook: 'Genius', youtube: 'Genius', domain: 'genius.com', rssUrl: '' }
  },
  {
    name: 'Rolling Loud',
    slug: 'rolling-loud',
    category: 'charts',
    weight: 1.1,
    handles: { x: 'RollingLoud', instagram: 'rollingloud', tiktok: 'rollingloud', facebook: 'RollingLoudFest', youtube: 'RollingLoud', domain: '', rssUrl: '' }
  }
]

module.exports = TOP_50_HIPHOP_SOURCES
