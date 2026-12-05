document.addEventListener('DOMContentLoaded', async () => {
    const urlParams = new URLSearchParams(window.location.search);
    const movieId = urlParams.get('id') || urlParams.get('movie');
    let episodeSlug = urlParams.get('tap') || urlParams.get('ep') || "1";
    let currentServerName = urlParams.get('sv') || urlParams.get('server') || (movieId ? localStorage.getItem(`dauphim-preferred-server:${movieId}`) : null);

    const movies = await window.DauPhimData.loadConfiguredMovies();
    const movie = movies[movieId];
    const videoElement = document.getElementById('video-player');
    const playerSection = document.querySelector('.player-section');
    const episodeListContainer = document.getElementById('episode-list');
    const serverListContainer = document.getElementById('server-list');
    let hlsInstance = null;
    let currentPlaylistObjectUrl = null;
    let playerLoadToken = 0;
    let resumePromptShown = false;
    let lastProgressSave = 0;
    let gestureState = null;
    let gestureHudTimer = null;
    let webBrightnessPercent = 100;
    const resumeThreshold = 20;
    const completedBuffer = 30;
    const gestureActivationDistance = 10;

    videoElement.autoplay = false;
    videoElement.removeAttribute('autoplay');

    if (!movie) {
        document.body.innerHTML = "<h1 style='color:white; text-align:center; margin-top:50px;'>Không tìm thấy phim này sếp ơi! 🍓</h1>";
        return;
    }

    let currentEpisode = movie.episodes.find(ep => ep.slug === episodeSlug) || movie.episodes[0];
    if (currentEpisode && currentEpisode.slug !== episodeSlug) {
        episodeSlug = currentEpisode.slug;
    }

    function renderServerButtons() {
        serverListContainer.innerHTML = '';
        if (!currentEpisode) return;

        const serverNames = Object.keys(currentEpisode.servers);
        if (!currentServerName || !currentEpisode.servers[currentServerName]) {
            currentServerName = serverNames[0]; // Mặc định server đầu tiên nếu không khớp
        }

        if (movieId && currentServerName) {
            localStorage.setItem(`dauphim-preferred-server:${movieId}`, currentServerName);
        }

        serverNames.forEach(svName => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.innerText = svName;
            btn.className = 'sv-btn';
            if (svName === currentServerName) btn.classList.add('active');

            btn.onclick = () => {
                if (window.DauPhimParty && window.DauPhimParty.role === 'guest') {
                    showPartyToast('Chỉ chủ phòng mới có thể đổi nguồn phát 🔒');
                    return;
                }
                if (currentServerName === svName) return;
                currentServerName = svName;
                if (movieId) {
                    localStorage.setItem(`dauphim-preferred-server:${movieId}`, svName);
                }

                // Đổi server trong URL
                const newUrl = new URL(window.location.href);
                newUrl.searchParams.set('sv', svName);
                window.history.pushState({}, '', newUrl);

                // Cập nhật giao diện nút
                document.querySelectorAll('.sv-btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');

                // Đồng bộ link tất cả các nút tập phim
                updateEpisodeLinks(currentServerName);

                // Load link mới
                initPlayer(currentEpisode.servers[svName]);

                if (window.DauPhimParty && window.DauPhimParty.isHost) {
                    window.DauPhimParty.broadcast('CHANGE_SERVER', {
                        movieId,
                        epSlug: episodeSlug,
                        server: svName
                    });
                }
            };
            serverListContainer.appendChild(btn);
        });

        renderAndroidPipButton();
        renderWebPipButton();
    }

    function updateEpisodeLinks(svName) {
        document.querySelectorAll('#episode-list .ep-btn').forEach(btn => {
            const slug = btn.dataset.slug;
            if (slug) {
                btn.href = `watch.html?id=${encodeURIComponent(movieId)}&tap=${encodeURIComponent(slug)}${svName ? '&sv=' + encodeURIComponent(svName) : ''}`;
            }
        });
    }

    const WATCHED_KEY = `dauphim-watched:${movieId}`;

    function getWatchedSet() {
        try {
            const raw = localStorage.getItem(WATCHED_KEY);
            return new Set(raw ? JSON.parse(raw) : []);
        } catch (e) {
            return new Set();
        }
    }

    function markEpisodeWatched(slug) {
        if (!slug) return;
        const watched = getWatchedSet();
        if (!watched.has(slug)) {
            watched.add(slug);
            try {
                localStorage.setItem(WATCHED_KEY, JSON.stringify([...watched]));
            } catch (e) {}
        }
        document.querySelectorAll('#episode-list .ep-btn').forEach(b => {
            if (b.dataset.slug === slug) b.classList.add('watched');
        });
    }

    function switchEpisode(targetSlug, shouldPushState = true) {
        if (targetSlug === episodeSlug && hlsInstance) {
            return;
        }

        saveProgress();

        const existingPrompt = playerSection.querySelector('.resume-prompt');
        if (existingPrompt) existingPrompt.remove();

        episodeSlug = targetSlug;
        currentEpisode = movie.episodes.find(ep => ep.slug === episodeSlug) || movie.episodes[0];

        if (shouldPushState) {
            const newUrl = new URL(window.location.href);
            newUrl.searchParams.set('tap', episodeSlug);
            if (currentServerName) {
                newUrl.searchParams.set('sv', currentServerName);
            }
            window.history.pushState({}, '', newUrl);
        }

        // Cập nhật giao diện nút tập đang chọn
        document.querySelectorAll('#episode-list .ep-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.slug === episodeSlug);
        });

        // Cập nhật tiêu đề
        document.getElementById('movie-title').innerText = `${movie.name} - Tập ${currentEpisode?.name || episodeSlug}`;
        document.title = `Xem phim ${movie.name} - Tập ${currentEpisode?.name || episodeSlug} - DâuPhim`;

        // Render lại server buttons để đồng bộ với server đang chọn
        renderServerButtons();

        // Cập nhật lại link các tập khác
        updateEpisodeLinks(currentServerName);

        // Phát video tập mới
        if (currentEpisode && currentEpisode.servers[currentServerName]) {
            initPlayer(currentEpisode.servers[currentServerName]);
        }
    }

    // Hiển thị thông tin phim ban đầu
    document.getElementById('movie-title').innerText = `${movie.name} - Tập ${currentEpisode?.name || episodeSlug}`;
    document.getElementById('movie-desc').innerText = movie.description;
    document.title = `Xem phim ${movie.name} - Tập ${currentEpisode?.name || episodeSlug} - DâuPhim`;

    // Render danh sách Server ban đầu
    renderServerButtons();

    // Render danh sách tập
    const initialWatched = getWatchedSet();
    movie.episodes.forEach(ep => {
        const btn = document.createElement('a');
        btn.dataset.slug = ep.slug;
        btn.href = `watch.html?id=${encodeURIComponent(movieId)}&tap=${encodeURIComponent(ep.slug)}${currentServerName ? '&sv=' + encodeURIComponent(currentServerName) : ''}`;
        btn.innerText = ep.name;
        btn.className = 'ep-btn';
        if (initialWatched.has(ep.slug) || localStorage.getItem(`dauphim-progress:${movieId}:${ep.slug}`)) btn.classList.add('watched');
        if (ep.slug === episodeSlug) btn.classList.add('active');

        btn.addEventListener('click', (e) => {
            if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                if (window.DauPhimParty && window.DauPhimParty.role === 'guest') {
                    showPartyToast('Chỉ chủ phòng mới có thể chọn tập 🔒');
                    return;
                }
                switchEpisode(ep.slug);
                if (window.DauPhimParty && window.DauPhimParty.isHost) {
                    window.DauPhimParty.broadcast('CHANGE_EPISODE', {
                        movieId,
                        epSlug: ep.slug,
                        server: currentServerName
                    });
                }
            }
        });

        episodeListContainer.appendChild(btn);
    });

    // Khởi tạo Player tập đầu
    if (currentEpisode && currentEpisode.servers[currentServerName]) {
        initPlayer(currentEpisode.servers[currentServerName]);
    }

    // Lắng nghe nút Back/Forward của trình duyệt
    window.addEventListener('popstate', () => {
        const params = new URLSearchParams(window.location.search);
        const tap = params.get('tap') || "1";
        const sv = params.get('sv');
        if (sv) currentServerName = sv;
        switchEpisode(tap, false);
    });

    async function initPlayer(m3u8Url) {
        const loadToken = ++playerLoadToken;
        markEpisodeWatched(episodeSlug);

        if (hlsInstance) {
            hlsInstance.destroy();
            hlsInstance = null;
        }

        if (currentPlaylistObjectUrl) {
            URL.revokeObjectURL(currentPlaylistObjectUrl);
            currentPlaylistObjectUrl = null;
        }

        resumePromptShown = false;
        videoElement.removeAttribute('src');
        videoElement.load();

        const existingIframe = playerSection.querySelector('iframe.embed-player');
        const isEmbed = m3u8Url && (
            m3u8Url.includes('streamrpt1.site') ||
            m3u8Url.includes('dailymotion.com') ||
            m3u8Url.includes('abysscdn.com') ||
            m3u8Url.includes('/embed/') ||
            m3u8Url.includes('play-fb')
        );

        if (isEmbed) {
            videoElement.style.display = 'none';
            let iframe = existingIframe;
            if (!iframe) {
                iframe = document.createElement('iframe');
                iframe.className = 'embed-player';
                iframe.setAttribute('allowfullscreen', 'true');
                iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-forms allow-pointer-lock');
                iframe.setAttribute('allow', 'autoplay; fullscreen; encrypted-media; picture-in-picture');
                playerSection.appendChild(iframe);
            }
            iframe.setAttribute('referrerpolicy', 'no-referrer');
            iframe.style.display = 'block';
            iframe.src = m3u8Url.replace(/&amp;/g, '&');
            return;
        }

        if (existingIframe) {
            existingIframe.style.display = 'none';
            existingIframe.src = '';
        }
        videoElement.setAttribute('referrerpolicy', 'no-referrer');
        videoElement.style.display = 'block';

        const playableUrl = await preparePlayableUrl(m3u8Url);
        if (loadToken !== playerLoadToken) {
            if (playableUrl !== m3u8Url) URL.revokeObjectURL(playableUrl);
            return;
        }
        if (playableUrl !== m3u8Url) {
            currentPlaylistObjectUrl = playableUrl;
        }

        if (playableUrl.includes('.mp4')) {
            videoElement.src = playableUrl;
            videoElement.addEventListener('loadedmetadata', handlePlayerReady, { once: true });
            return;
        }

        if (Hls.isSupported()) {
            hlsInstance = new Hls({
                enableWorker: true,
                lowLatencyMode: false,
                maxBufferLength: 30,
                maxMaxBufferLength: 60,
                backBufferLength: 30,
                fragLoadingMaxRetry: 5,
                manifestLoadingMaxRetry: 5,
                levelLoadingMaxRetry: 5,
                fragLoadingRetryDelay: 1000,
                manifestLoadingRetryDelay: 1000,
                levelLoadingRetryDelay: 1000,
                startFragPrefetch: true
            });
            hlsInstance.loadSource(playableUrl);
            hlsInstance.attachMedia(videoElement);
            hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => handlePlayerReady());
            hlsInstance.on(Hls.Events.ERROR, (event, data) => {
                if (data.fatal) {
                    switch (data.type) {
                        case Hls.ErrorTypes.NETWORK_ERROR:
                            console.warn('HLS network error, attempting recovery...', data);
                            hlsInstance.startLoad();
                            break;
                        case Hls.ErrorTypes.MEDIA_ERROR:
                            console.warn('HLS media error, attempting recovery...', data);
                            hlsInstance.recoverMediaError();
                            break;
                        default:
                            console.error('HLS fatal error:', data);
                            hlsInstance.destroy();
                            break;
                    }
                }
            });
        } else if (videoElement.canPlayType('application/vnd.apple.mpegurl')) {
            videoElement.src = playableUrl;
            videoElement.addEventListener('loadedmetadata', handlePlayerReady, { once: true });
        }
    }

    async function preparePlayableUrl(m3u8Url) {
        if (!m3u8Url || !m3u8Url.includes('.m3u8')) {
            return m3u8Url;
        }

        // Fast pass-through: only spend time inspecting playlists that could contain ad segments
        if (!m3u8Url.includes('/adjump/')) {
            return m3u8Url;
        }

        try {
            const masterPlaylist = await fetchPlaylistText(m3u8Url);
            const mediaPlaylistUrl = getFirstVariantUrl(masterPlaylist, m3u8Url) || m3u8Url;
            const mediaPlaylist = mediaPlaylistUrl === m3u8Url
                ? masterPlaylist
                : await fetchPlaylistText(mediaPlaylistUrl);

            if (!mediaPlaylist.includes('/adjump/')) {
                return m3u8Url;
            }

            const cleanPlaylist = cleanAdSegments(mediaPlaylist, mediaPlaylistUrl);
            
            if (!cleanPlaylist || cleanPlaylist.length === mediaPlaylist.length) {
                return m3u8Url;
            }

            return URL.createObjectURL(new Blob([cleanPlaylist], {
                type: 'application/vnd.apple.mpegurl'
            }));
        } catch (error) {
            console.warn('Using original playlist because ad cleanup failed.', error);
            return m3u8Url;
        }
    }

    async function fetchPlaylistText(url) {
        const response = await fetch(url, { cache: 'no-store' });
        if (!response.ok) {
            throw new Error(`Cannot load playlist: ${response.status}`);
        }
        return response.text();
    }

    function getFirstVariantUrl(playlist, baseUrl) {
        const lines = playlist.split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
            if (lines[index].startsWith('#EXT-X-STREAM-INF')) {
                const variantPath = lines[index + 1]?.trim();
                if (variantPath && !variantPath.startsWith('#')) {
                    return new URL(variantPath, baseUrl).href;
                }
            }
        }
        return null;
    }

    function cleanAdSegments(playlist, baseUrl) {
        const lines = playlist.split(/\r?\n/);
        const cleanLines = [];

        function isAdSegment(urlStr) {
            if (!urlStr || urlStr.startsWith('#')) return false;
            if (urlStr.includes('/adjump/')) return true;
            return false;
        }

        for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index];
            const trimmed = line.trim();
            const nextLine = lines[index + 1]?.trim() || '';

            if (trimmed === '#EXT-X-DISCONTINUITY') {
                continue;
            }

            if (trimmed.startsWith('#EXTINF')) {
                if (isAdSegment(nextLine)) {
                    index += 1;
                    continue;
                }
            }

            if (isAdSegment(trimmed)) {
                continue;
            }

            if (trimmed && !trimmed.startsWith('#')) {
                try {
                    cleanLines.push(new URL(trimmed, baseUrl).href);
                } catch (e) {
                    cleanLines.push(trimmed);
                }
                continue;
            }

            cleanLines.push(line.replace(/URI="([^"]+)"/g, (_, uri) => {
                if (isAdSegment(uri)) {
                    return 'URI=""';
                }
                try {
                    return `URI="${new URL(uri, baseUrl).href}"`;
                } catch (e) {
                    return `URI="${uri}"`;
                }
            }));
        }

        return cleanLines.join('\n');
    }

    function progressKey() {
        return `dauphim-progress:${movieId}:${episodeSlug}`;
    }

    function getSavedProgress() {
        try {
            const progress = JSON.parse(localStorage.getItem(progressKey()));
            if (!progress || !Number.isFinite(progress.time)) {
                return null;
            }
            return progress;
        } catch (error) {
            return null;
        }
    }

    function clearSavedProgress() {
        localStorage.removeItem(progressKey());
    }

    function saveProgress() {
        const currentTime = videoElement.currentTime || 0;
        const duration = videoElement.duration || 0;
        if (currentTime < 5 || !Number.isFinite(duration) || duration <= 0) {
            return;
        }

        if (duration - currentTime <= completedBuffer) {
            clearSavedProgress();
            return;
        }

        const now = Date.now();
        if (now - lastProgressSave < 5000) {
            return;
        }

        lastProgressSave = now;
        localStorage.setItem(progressKey(), JSON.stringify({
            time: Math.floor(currentTime),
            duration: Math.floor(duration),
            updatedAt: now
        }));
    }

    function formatTime(seconds) {
        const safeSeconds = Math.max(0, Math.floor(seconds || 0));
        const hours = Math.floor(safeSeconds / 3600);
        const minutes = Math.floor((safeSeconds % 3600) / 60);
        const secs = safeSeconds % 60;
        if (hours > 0) {
            return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
        }
        return `${minutes}:${String(secs).padStart(2, '0')}`;
    }

    let unmuteBadge = null;
    let bigPlayOverlay = null;

    function removeUnmuteBadge() {
        if (unmuteBadge) {
            unmuteBadge.remove();
            unmuteBadge = null;
        }
    }

    function removeBigPlayOverlay() {
        if (bigPlayOverlay) {
            bigPlayOverlay.remove();
            bigPlayOverlay = null;
        }
    }

    function showUnmuteBadge() {
        removeUnmuteBadge();
        unmuteBadge = document.createElement('button');
        unmuteBadge.type = 'button';
        unmuteBadge.className = 'unmute-badge';
        unmuteBadge.innerHTML = '🔊 Bấm để bật âm thanh';
        unmuteBadge.onclick = (e) => {
            e.stopPropagation();
            videoElement.muted = false;
            removeUnmuteBadge();
        };
        playerSection.appendChild(unmuteBadge);
    }

    function showBigPlayOverlay() {
        removeBigPlayOverlay();
        bigPlayOverlay = document.createElement('button');
        bigPlayOverlay.type = 'button';
        bigPlayOverlay.className = 'big-play-btn';
        bigPlayOverlay.setAttribute('aria-label', 'Bấm để phát video');
        bigPlayOverlay.innerHTML = '<span class="play-icon">▶</span>';
        bigPlayOverlay.onclick = (e) => {
            e.stopPropagation();
            removeBigPlayOverlay();
            removeUnmuteBadge();
            videoElement.muted = false;
            videoElement.play().catch(() => {});
        };
        playerSection.appendChild(bigPlayOverlay);
    }

    function playVideo() {
        removeBigPlayOverlay();
        const playPromise = videoElement.play();
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch((err) => {
                console.warn('Autoplay unmuted blocked by browser policy, trying muted autoplay:', err);
                videoElement.muted = true;
                videoElement.play().then(() => {
                    showUnmuteBadge();
                }).catch(() => {
                    videoElement.muted = false;
                    showBigPlayOverlay();
                });
            });
        }
    }

    function seekAndPlay(time) {
        videoElement.currentTime = Math.max(0, time);
        playVideo();
    }

    function setupMediaSession() {
        if (!('mediaSession' in navigator)) {
            return;
        }

        navigator.mediaSession.metadata = new MediaMetadata({
            title: movie.name,
            artist: `Tập ${episodeSlug}`,
        });

        const seekStep = 10;
        navigator.mediaSession.setActionHandler('play', () => playVideo());
        navigator.mediaSession.setActionHandler('pause', () => videoElement.pause());
        navigator.mediaSession.setActionHandler('seekbackward', ({ seekOffset }) => {
            videoElement.currentTime = Math.max(0, videoElement.currentTime - (seekOffset || seekStep));
        });
        navigator.mediaSession.setActionHandler('seekforward', ({ seekOffset }) => {
            const duration = videoElement.duration || 0;
            videoElement.currentTime = Math.min(duration, videoElement.currentTime + (seekOffset || seekStep));
        });
        navigator.mediaSession.setActionHandler('seekto', ({ seekTime }) => {
            videoElement.currentTime = seekTime;
        });
    }

    function updateMediaSessionPosition() {
        if (!('mediaSession' in navigator)) {
            return;
        }

        const duration = videoElement.duration;
        if (!Number.isFinite(duration) || duration <= 0) {
            return;
        }

        try {
            navigator.mediaSession.setPositionState({
                duration,
                playbackRate: videoElement.playbackRate || 1,
                position: videoElement.currentTime || 0,
            });
        } catch (_) {}
    }

    function handlePlayerReady() {
        setupMediaSession();

        const savedProgress = getSavedProgress();
        const duration = videoElement.duration || savedProgress?.duration || 0;
        const canResume = savedProgress
            && savedProgress.time >= resumeThreshold
            && (!duration || savedProgress.time < duration - completedBuffer);

        const isGuest = window.DauPhimParty && window.DauPhimParty.role === 'guest';
        if (canResume && !resumePromptShown && !isGuest) {
            showResumePrompt(savedProgress.time);
            return;
        }

        playVideo();
    }

    function showResumePrompt(savedTime) {
        resumePromptShown = true;
        const prompt = createResumePrompt(savedTime);
        playerSection.appendChild(prompt);

        prompt.querySelector('[data-resume-play]').addEventListener('click', () => {
            prompt.remove();
            seekAndPlay(savedTime);
        });

        prompt.querySelector('[data-resume-restart]').addEventListener('click', () => {
            prompt.remove();
            clearSavedProgress();
            seekAndPlay(0);
        });
    }

    function createResumePrompt(savedTime) {
        const prompt = document.createElement('div');
        prompt.className = 'resume-prompt';
        prompt.innerHTML = `
            <div class="resume-card">
                <span class="resume-kicker">Đang xem dở</span>
                <strong>Xem tiếp từ ${formatTime(savedTime)}?</strong>
                <div class="resume-actions">
                    <button type="button" class="resume-primary" data-resume-play>Xem tiếp</button>
                    <button type="button" class="resume-secondary" data-resume-restart>Xem lại từ đầu</button>
                </div>
            </div>
        `;
        return prompt;
    }

    function renderWebPipButton() {
        if (window.DauPhimAndroid) {
            return;
        }

        const hasStandardPip = Boolean(
            document.pictureInPictureEnabled &&
            typeof videoElement.requestPictureInPicture === 'function'
        );
        const hasWebkitPip = Boolean(
            typeof videoElement.webkitSetPresentationMode === 'function' &&
            (!videoElement.webkitSupportsPresentationMode || videoElement.webkitSupportsPresentationMode('picture-in-picture'))
        );

        if (!hasStandardPip && !hasWebkitPip) {
            return;
        }

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'sv-btn pip-btn';
        button.innerText = 'Pop-up';
        button.setAttribute('aria-label', 'Mở video dạng pop-up');
        button.addEventListener('click', async () => {
            if (videoElement.style.display === 'none') {
                showPartyToast('Nguồn phát hiện tại không hỗ trợ Pop-up, hãy chọn nguồn HLS/Vietsub');
                return;
            }
            if (videoElement.readyState === 0) {
                showPartyToast('Video đang tải, hãy bấm phát trước khi mở Pop-up');
                return;
            }
            try {
                if (typeof videoElement.webkitSupportsPresentationMode === 'function' &&
                    videoElement.webkitSupportsPresentationMode('picture-in-picture')) {
                    const nextMode = videoElement.webkitPresentationMode === 'picture-in-picture'
                        ? 'inline'
                        : 'picture-in-picture';
                    videoElement.webkitSetPresentationMode(nextMode);
                    return;
                }
                if (document.pictureInPictureElement) {
                    await document.exitPictureInPicture();
                } else {
                    await videoElement.requestPictureInPicture();
                }
            } catch (err) {
                console.warn('PiP error:', err);
                showPartyToast('Trình duyệt chưa sẵn sàng mở Pop-up, hãy bấm phát video trước');
            }
        });
        serverListContainer.appendChild(button);
    }

    function renderAndroidPipButton() {
        const androidBridge = window.DauPhimAndroid;
        if (!androidBridge || !androidBridge.isPictureInPictureSupported()) {
            return;
        }

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'sv-btn pip-btn';
        button.innerText = 'Pop-up';
        button.setAttribute('aria-label', 'Mở video dạng pop-up');
        button.addEventListener('click', () => {
            androidBridge.enterPictureInPicture();
        });
        serverListContainer.appendChild(button);
    }

    function clampPercent(value) {
        return Math.max(0, Math.min(100, Math.round(value)));
    }

    function getAndroidBridge() {
        return window.DauPhimAndroid || null;
    }

    function getCurrentVolumePercent() {
        const androidBridge = getAndroidBridge();
        if (androidBridge && typeof androidBridge.getVolumePercent === 'function') {
            return clampPercent(androidBridge.getVolumePercent());
        }
        return clampPercent(videoElement.volume * 100);
    }

    function setVolumePercent(percent) {
        const safePercent = clampPercent(percent);
        const androidBridge = getAndroidBridge();
        if (androidBridge && typeof androidBridge.setVolumePercent === 'function') {
            androidBridge.setVolumePercent(safePercent);
            return safePercent;
        }

        videoElement.muted = false;
        videoElement.volume = safePercent / 100;
        return safePercent;
    }

    function getCurrentBrightnessPercent() {
        const androidBridge = getAndroidBridge();
        if (androidBridge && typeof androidBridge.getBrightnessPercent === 'function') {
            return clampPercent(androidBridge.getBrightnessPercent());
        }
        return webBrightnessPercent;
    }

    function setBrightnessPercent(percent) {
        const safePercent = Math.max(5, clampPercent(percent));
        const androidBridge = getAndroidBridge();
        if (androidBridge && typeof androidBridge.setBrightnessPercent === 'function') {
            androidBridge.setBrightnessPercent(safePercent);
            return safePercent;
        }

        webBrightnessPercent = safePercent;
        playerSection.style.setProperty('--video-brightness', `${safePercent}%`);
        return safePercent;
    }

    function createGestureHud() {
        const hud = document.createElement('div');
        hud.className = 'gesture-hud';
        hud.innerHTML = `
            <span class="gesture-hud-icon"></span>
            <strong class="gesture-hud-label"></strong>
            <span class="gesture-hud-bar"><span></span></span>
            <small class="gesture-hud-value"></small>
        `;
        playerSection.appendChild(hud);
        return hud;
    }

    function showGestureHud(type, percent) {
        const hud = playerSection.querySelector('.gesture-hud') || createGestureHud();
        hud.classList.add('visible');
        hud.dataset.type = type;
        hud.querySelector('.gesture-hud-icon').textContent = type === 'volume' ? 'Âm' : 'Sáng';
        hud.querySelector('.gesture-hud-label').textContent = type === 'volume' ? 'Âm lượng' : 'Ánh sáng';
        hud.querySelector('.gesture-hud-value').textContent = `${percent}%`;
        hud.querySelector('.gesture-hud-bar span').style.width = `${percent}%`;

        clearTimeout(gestureHudTimer);
        gestureHudTimer = setTimeout(() => {
            hud.classList.remove('visible');
        }, 850);
    }

    function startGesture(event) {
        if (!event.touches || event.touches.length !== 1 || event.target.closest('.resume-prompt')) {
            return;
        }

        const touch = event.touches[0];
        const bounds = playerSection.getBoundingClientRect();
        const type = touch.clientX - bounds.left > bounds.width / 2 ? 'volume' : 'brightness';
        gestureState = {
            type,
            startY: touch.clientY,
            height: Math.max(bounds.height, 1),
            started: false,
            initialPercent: type === 'volume' ? getCurrentVolumePercent() : getCurrentBrightnessPercent()
        };
    }

    function moveGesture(event) {
        if (!gestureState || !event.touches || event.touches.length !== 1) {
            return;
        }

        const touch = event.touches[0];
        const deltaY = gestureState.startY - touch.clientY;
        if (!gestureState.started && Math.abs(deltaY) < gestureActivationDistance) {
            return;
        }

        gestureState.started = true;
        event.preventDefault();

        const deltaPercent = (deltaY / gestureState.height) * 120;
        const targetPercent = gestureState.initialPercent + deltaPercent;
        const appliedPercent = gestureState.type === 'volume'
            ? setVolumePercent(targetPercent)
            : setBrightnessPercent(targetPercent);
        showGestureHud(gestureState.type, appliedPercent);
    }

    function endGesture() {
        gestureState = null;
    }

    playerSection.addEventListener('touchstart', startGesture, { passive: true });
    playerSection.addEventListener('touchmove', moveGesture, { passive: false });
    playerSection.addEventListener('touchend', endGesture);
    playerSection.addEventListener('touchcancel', endGesture);

    videoElement.addEventListener('click', () => {
        if (videoElement.muted) {
            videoElement.muted = false;
            removeUnmuteBadge();
        }
    });
    videoElement.addEventListener('playing', () => {
        removeBigPlayOverlay();
    });
    videoElement.addEventListener('timeupdate', () => { saveProgress(); updateMediaSessionPosition(); });
    videoElement.addEventListener('pause', saveProgress);
    videoElement.addEventListener('ended', () => {
        clearSavedProgress();
        const currentIndex = movie.episodes.findIndex(ep => ep.slug === episodeSlug);
        if (currentIndex < 0 || movie.episodes.length <= 1) return;

        // Tự động chuyển tiếp tập tiếp theo theo mạch phim
        // Nếu danh sách tập sắp xếp từ mới nhất (165 -> 1), tập tiếp theo là currentIndex - 1
        const firstNum = parseFloat(movie.episodes[0].name.replace(/[^\d.]/g, ''));
        const lastNum = parseFloat(movie.episodes[movie.episodes.length - 1].name.replace(/[^\d.]/g, ''));
        const isDescending = !isNaN(firstNum) && !isNaN(lastNum) ? firstNum > lastNum : true;

        let nextEp = null;
        if (isDescending) {
            if (currentIndex > 0) {
                nextEp = movie.episodes[currentIndex - 1];
            }
        } else {
            if (currentIndex < movie.episodes.length - 1) {
                nextEp = movie.episodes[currentIndex + 1];
            }
        }

        if (nextEp) {
            switchEpisode(nextEp.slug);
            if (window.DauPhimParty && window.DauPhimParty.isHost) {
                window.DauPhimParty.broadcast('CHANGE_EPISODE', {
                    movieId,
                    epSlug: nextEp.slug,
                    server: currentServerName
                });
            }
        }
    });

    let isApplyingRemoteSync = false;
    let partyToastTimer = null;

    function showPartyToast(message) {
        let toast = document.getElementById('party-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'party-toast';
            toast.className = 'party-toast';
            document.body.appendChild(toast);
        }
        toast.textContent = message;
        toast.classList.add('visible');
        clearTimeout(partyToastTimer);
        partyToastTimer = setTimeout(() => {
            toast.classList.remove('visible');
        }, 2500);
    }

    function setupWatchPartyPlayerHooks() {
        if (!window.DauPhimParty) return;

        videoElement.addEventListener('play', () => {
            if (isApplyingRemoteSync) return;
            if (window.DauPhimParty.isHost) {
                window.DauPhimParty.broadcast('PLAY', { time: videoElement.currentTime });
            }
        });

        videoElement.addEventListener('pause', () => {
            if (isApplyingRemoteSync) return;
            if (window.DauPhimParty.isHost) {
                window.DauPhimParty.broadcast('PAUSE', { time: videoElement.currentTime });
            } else if (window.DauPhimParty.role === 'guest') {
                showPartyToast('Chỉ chủ phòng mới có thể tạm dừng video 🔒');
                // Khôi phục lại trạng thái phát nếu chủ phòng đang xem
                setTimeout(() => {
                    if (window.DauPhimParty.isConnected) playVideo();
                }, 200);
            }
        });

        videoElement.addEventListener('seeked', () => {
            if (isApplyingRemoteSync) return;
            if (window.DauPhimParty.isHost) {
                window.DauPhimParty.broadcast('SEEK', { time: videoElement.currentTime });
            }
        });

        // Cung cấp state ban đầu đầy đủ khi có Guest mới kết nối vào phòng
        window.DauPhimParty.callbacks.onRequestInitialState = () => {
            return {
                time: videoElement.currentTime,
                paused: videoElement.paused,
                movieId: movieId,
                epSlug: episodeSlug,
                server: currentServerName
            };
        };

        setInterval(() => {
            if (window.DauPhimParty.isHost && window.DauPhimParty.isConnected) {
                window.DauPhimParty.broadcast('HEARTBEAT', {
                    time: videoElement.currentTime,
                    paused: videoElement.paused,
                    movieId: movieId,
                    epSlug: episodeSlug,
                    server: currentServerName
                });
            }
        }, 2000);

        window.DauPhimParty.callbacks.onSync = (msg) => {
            if (window.DauPhimParty.isHost) return;
            isApplyingRemoteSync = true;

            if (msg.type === 'PLAY') {
                videoElement.currentTime = msg.payload.time;
                playVideo();
            } else if (msg.type === 'PAUSE') {
                videoElement.currentTime = msg.payload.time;
                videoElement.pause();
            } else if (msg.type === 'SEEK') {
                videoElement.currentTime = msg.payload.time;
            } else if (msg.type === 'HEARTBEAT') {
                // Tự động chuyển tập/server nếu Guest đang ở khác tập/server so với Host
                if (msg.payload.epSlug && msg.payload.epSlug !== episodeSlug) {
                    if (msg.payload.server) currentServerName = msg.payload.server;
                    switchEpisode(msg.payload.epSlug, true);
                    setTimeout(() => { isApplyingRemoteSync = false; }, 300);
                    return;
                }
                if (msg.payload.server && msg.payload.server !== currentServerName) {
                    currentServerName = msg.payload.server;
                    renderServerButtons();
                    if (currentEpisode && currentEpisode.servers[currentServerName]) {
                        initPlayer(currentEpisode.servers[currentServerName]);
                    }
                    setTimeout(() => { isApplyingRemoteSync = false; }, 300);
                    return;
                }

                // Xóa dialog resume nếu có đang chặn màn hình Guest
                const existingPrompt = playerSection.querySelector('.resume-prompt');
                if (existingPrompt) existingPrompt.remove();

                if (window.DauPhimProtocol) {
                    const { action, targetTime, playbackRate } = window.DauPhimProtocol.calculateDriftAction(
                        videoElement.currentTime,
                        msg.payload.time
                    );
                    if (action === 'speed_up') {
                        videoElement.playbackRate = playbackRate;
                    } else if (action === 'seek') {
                        videoElement.currentTime = targetTime;
                        videoElement.playbackRate = 1.0;
                    } else {
                        videoElement.playbackRate = 1.0;
                    }
                }

                if (msg.payload.paused) {
                    if (!videoElement.paused) videoElement.pause();
                } else {
                    if (videoElement.paused) playVideo();
                }
            } else if (msg.type === 'CHANGE_EPISODE') {
                if (msg.payload.epSlug && msg.payload.epSlug !== episodeSlug) {
                    if (msg.payload.server) currentServerName = msg.payload.server;
                    switchEpisode(msg.payload.epSlug, true);
                }
            } else if (msg.type === 'CHANGE_SERVER') {
                if (msg.payload.server && msg.payload.server !== currentServerName) {
                    currentServerName = msg.payload.server;
                    renderServerButtons();
                    if (currentEpisode && currentEpisode.servers[currentServerName]) {
                        initPlayer(currentEpisode.servers[currentServerName]);
                    }
                }
            }

            setTimeout(() => { isApplyingRemoteSync = false; }, 300);
        };
    }

    setupWatchPartyPlayerHooks();
    window.addEventListener('pagehide', saveProgress);
    document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgress(); });
});
