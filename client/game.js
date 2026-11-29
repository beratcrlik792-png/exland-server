import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

(() => {
  "use strict";

  const loader = new GLTFLoader();

  const MODEL_PATH = "./assets/models/characters/";
  const ANIMATION_PATH = "./assets/models/animations/";

  const MODELS = {
    male: "Military_Male_04.glb",
    female: "Military_Female_02.glb"
  };

  const ANIMATION_FILES = {
    walk: "walk.glb",
    jog: "jog.glb",
    crouch: "crouch-walk.glb",
    knockback: "knockback.glb"
  };

  const game = {
    socket: null,
    scene: null,
    camera: null,
    renderer: null,

    player: null,
    players: new Map(),

    keys: {},
    running: false,
    started: false,

    x: 0,
    z: 0,

    speed: 0.16,
    cameraAngle: 0,
    cameraDistance: 7,

    lastSend: 0,
    clock: new THREE.Clock(),

    clips: {},
    crouching: false,
    localGender: "male"
  };

  function loadGLB(path) {
    return new Promise((resolve, reject) => {
      loader.load(path, resolve, undefined, reject);
    });
  }

  async function loadAnimations() {
    for (const [name, file] of Object.entries(ANIMATION_FILES)) {
      try {
        const gltf = await loadGLB(ANIMATION_PATH + file);

        if (gltf.animations?.length) {
          const clip = gltf.animations[0].clone();
          clip.name = name;
          game.clips[name] = clip;
        }
      } catch (error) {
        console.warn("Animasyon yüklenemedi:", file, error);
      }
    }
  }

  function normalizeModel(model) {
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());

    if (size.y > 0) {
      model.scale.setScalar(1.8 / size.y);
    }

    const scaled = new THREE.Box3().setFromObject(model);
    const center = scaled.getCenter(new THREE.Vector3());

    model.position.x -= center.x;
    model.position.z -= center.z;
    model.position.y -= scaled.min.y;
  }

  function createFallbackPlayer(color = 0x22c55e) {
    const group = new THREE.Group();

    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.8, 1.1, 0.45),
      new THREE.MeshStandardMaterial({ color })
    );

    body.position.y = 1.05;
    body.castShadow = true;
    group.add(body);

    const head = new THREE.Mesh(
      new THREE.SphereGeometry(0.28, 20, 20),
      new THREE.MeshStandardMaterial({ color: 0xffd2a6 })
    );

    head.position.y = 1.85;
    group.add(head);

    const legs = new THREE.Mesh(
      new THREE.BoxGeometry(0.65, 0.65, 0.4),
      new THREE.MeshStandardMaterial({ color: 0x1e293b })
    );

    legs.position.y = 0.35;
    group.add(legs);

    group.userData.mixer = null;
    group.userData.actions = {};
    group.userData.currentAction = null;

    return group;
  }

  async function createAnimatedPlayer(gender = "male", color = 0xffffff) {
    try {
      const gltf = await loadGLB(
        MODEL_PATH + (MODELS[gender] || MODELS.male)
      );

      const model = gltf.scene;
      normalizeModel(model);

      model.traverse(object => {
        if (object.isMesh) {
          object.castShadow = true;
          object.receiveShadow = true;
        }
      });

      const wrapper = new THREE.Group();
      wrapper.add(model);

      const mixer = new THREE.AnimationMixer(model);
      const actions = {};

      for (const clip of gltf.animations || []) {
        const key = clip.name.toLowerCase();
        actions[key] = mixer.clipAction(clip);

        if (/idle|stand|breath|wait|rest/.test(key) && !actions.idle) {
          actions.idle = actions[key];
        }

        if (/walk/.test(key) && !/crouch/.test(key) && !actions.walk) {
          actions.walk = actions[key];
        }

        if (/run|jog|sprint/.test(key) && !actions.jog) {
          actions.jog = actions[key];
        }

        if (/crouch/.test(key) && !actions.crouch) {
          actions.crouch = actions[key];
        }

        if (/hit|damage|knockback|hurt/.test(key) && !actions.knockback) {
          actions.knockback = actions[key];
        }
      }

      for (const [name, clip] of Object.entries(game.clips)) {
        actions[name] = mixer.clipAction(clip);
      }

      wrapper.userData.mixer = mixer;
      wrapper.userData.actions = actions;
      wrapper.userData.currentAction = null;

      if (actions.idle) {
        actions.idle.play();
        wrapper.userData.currentAction = actions.idle;
      }

      return wrapper;
    } catch (error) {
      console.error("Karakter yüklenemedi:", error);
      return createFallbackPlayer(color);
    }
  }

  function playAnimation(player, name, fade = 0.18) {
    if (!player) return;

    const actions = player.userData.actions || {};
    const next = actions[name];

    if (!next) return;

    const current = player.userData.currentAction;

    if (current === next && next.isRunning()) return;

    next.reset();
    next.enabled = true;

    if (name === "knockback") {
      next.setLoop(THREE.LoopOnce, 1);
      next.clampWhenFinished = true;
    } else {
      next.setLoop(THREE.LoopRepeat, Infinity);
      next.clampWhenFinished = false;
    }

    next.fadeIn(fade).play();

    if (current && current !== next) {
      current.fadeOut(fade);
    }

    player.userData.currentAction = next;
  }

  function createWorld() {
    game.scene = new THREE.Scene();
    game.scene.background = new THREE.Color(0x101827);
    game.scene.fog = new THREE.Fog(0x101827, 25, 100);

    game.camera = new THREE.PerspectiveCamera(70, 1, 0.1, 500);

    game.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: "high-performance"
    });

    game.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    game.renderer.shadowMap.enabled = true;

    const container = document.createElement("div");
    container.id = "exland3D";

    container.style.cssText = `
      position:relative;
      width:100%;
      height:70vh;
      min-height:350px;
      overflow:hidden;
      background:#101827;
      border-radius:12px;
      margin-top:12px;
      touch-action:none;
    `;

    const sceneElement = document.querySelector("#gameScene");

    if (sceneElement) {
      sceneElement.insertAdjacentElement("afterend", container);
    } else {
      document.body.appendChild(container);
    }

    container.appendChild(game.renderer.domElement);

    game.renderer.domElement.style.cssText = `
      width:100%;
      height:100%;
      display:block;
    `;

    game.scene.add(new THREE.HemisphereLight(0xffffff, 0x334155, 2));

    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(10, 20, 10);
    sun.castShadow = true;
    game.scene.add(sun);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(200, 200),
      new THREE.MeshStandardMaterial({
        color: 0x263449,
        roughness: 0.9
      })
    );

    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    game.scene.add(floor);

    const grid = new THREE.GridHelper(200, 100, 0x64748b, 0x334155);
    grid.position.y = 0.015;
    game.scene.add(grid);

    game.player = createFallbackPlayer();
    game.scene.add(game.player);

    setupCameraControls(container);

    try {
      const saved = JSON.parse(
        localStorage.getItem("exland_character") || "null"
      );

      game.localGender = saved?.gender === "female" ? "female" : "male";
    } catch {
      game.localGender = "male";
    }

    createAnimatedPlayer(game.localGender, 0x22c55e).then(model => {
      if (!game.running) return;

      const old = game.player;

      model.position.set(game.x, 0, game.z);

      game.scene.remove(old);
      game.scene.add(model);

      game.player = model;
      updateCamera();
    });

    resize();
    window.addEventListener("resize", resize);
  }

  function setupCameraControls(container) {
    let dragging = false;
    let previousX = 0;

    container.addEventListener("pointerdown", event => {
      dragging = true;
      previousX = event.clientX;
      container.setPointerCapture(event.pointerId);
    });

    container.addEventListener("pointermove", event => {
      if (!dragging) return;

      game.cameraAngle -= (event.clientX - previousX) * 0.006;
      previousX = event.clientX;
    });

    container.addEventListener("pointerup", () => dragging = false);
    container.addEventListener("pointercancel", () => dragging = false);

    container.addEventListener("wheel", event => {
      game.cameraDistance = THREE.MathUtils.clamp(
        game.cameraDistance + event.deltaY * 0.005,
        3,
        15
      );
    }, { passive: true });
  }

  function updateCamera() {
    if (!game.camera || !game.player) return;

    const angle = game.cameraAngle;
    const distance = game.cameraDistance;

    game.camera.position.set(
      game.player.position.x - Math.sin(angle) * distance,
      4,
      game.player.position.z - Math.cos(angle) * distance
    );

    game.camera.lookAt(
      game.player.position.x,
      1.1,
      game.player.position.z
    );
  }

  async function updateRemotePlayer(id, x, z) {
    if (!game.scene || !id) return;

    let object = game.players.get(id);

    if (!object) {
      object = createFallbackPlayer(0xef4444);
      game.players.set(id, object);
      game.scene.add(object);

      const model = await createAnimatedPlayer("male", 0xef4444);

      if (!game.players.has(id)) return;

      const old = game.players.get(id);
      model.position.copy(old.position);

      game.scene.remove(old);
      game.scene.add(model);

      game.players.set(id, model);
      object = model;
    }

    object.position.set(Number(x) || 0, 0, Number(z) || 0);
  }

  function removeRemotePlayer(id) {
    const object = game.players.get(id);

    if (object) {
      game.scene?.remove(object);
      game.players.delete(id);
    }
  }

  function sendPosition() {
    if (!game.socket || game.socket.readyState !== WebSocket.OPEN) return;

    game.socket.send(JSON.stringify({
      type: "move",
      x: game.x,
      y: 0,
      z: game.z
    }));
  }

  function setupKeyboard() {
    window.addEventListener("keydown", event => {
      const key = event.key.toLowerCase();

      const movementKeys = [
        "w", "a", "s", "d",
        "arrowup", "arrowdown",
        "arrowleft", "arrowright",
        "shift"
      ];

      if (movementKeys.includes(key)) {
        event.preventDefault();
        game.keys[key] = true;
      }
    });

    window.addEventListener("keyup", event => {
      game.keys[event.key.toLowerCase()] = false;
    });

    window.addEventListener("blur", () => {
      game.keys = {};
    });

    const crouchButton = document.querySelector("#crouch");

    crouchButton?.addEventListener("click", () => {
      game.crouching = !game.crouching;
      crouchButton.classList.toggle("muted", game.crouching);
    });
  }

  function update() {
    if (!game.running) return;

    const moving =
      game.keys.w || game.keys.a ||
      game.keys.s || game.keys.d ||
      game.keys.arrowup || game.keys.arrowdown ||
      game.keys.arrowleft || game.keys.arrowright;

    const sprinting = !!game.keys.shift;

    let speed = game.speed;

    if (game.crouching) speed *= 0.5;
    else if (sprinting) speed *= 1.7;

    if (game.keys.w || game.keys.arrowup) game.z -= speed;
    if (game.keys.s || game.keys.arrowdown) game.z += speed;
    if (game.keys.a || game.keys.arrowleft) game.x -= speed;
    if (game.keys.d || game.keys.arrowright) game.x += speed;

    game.x = THREE.MathUtils.clamp(game.x, -90, 90);
    game.z = THREE.MathUtils.clamp(game.z, -90, 90);

    const delta = game.clock.getDelta();

    if (game.player) {
      game.player.position.set(game.x, 0, game.z);

      if (moving) {
        const animation = game.crouching
          ? "crouch"
          : sprinting ? "jog" : "walk";

        playAnimation(game.player, animation);
      } else {
        playAnimation(game.player, "idle");
      }

      game.player.userData.mixer?.update(delta);
    }

    for (const player of game.players.values()) {
      player.userData.mixer?.update(delta);
    }

    const now = performance.now();

    if (now - game.lastSend > 50) {
      sendPosition();
      game.lastSend = now;
    }

    updateCamera();

    game.renderer.render(game.scene, game.camera);

    requestAnimationFrame(update);
  }

  function resize() {
    const container = document.querySelector("#exland3D");

    if (!container || !game.camera || !game.renderer) return;

    const width = container.clientWidth;
    const height = container.clientHeight;

    if (!width || !height) return;

    game.camera.aspect = width / height;
    game.camera.updateProjectionMatrix();

    game.renderer.setSize(width, height);
  }

  async function start(socket) {
    if (game.started) {
      connect(socket);
      return;
    }

    game.started = true;

    await loadAnimations();
    createWorld();
    connect(socket);
    setupKeyboard();

    game.running = true;
    game.clock.start();

    update();
  }

  function connect(socket) {
    game.socket = socket;
  }

  function playHitAnimation() {
    playAnimation(game.player, "knockback");
  }

  window.ExlandGame = {
    start,
    connect,
    playAnimation,
    playHitAnimation,
    updateRemotePlayer,
    removeRemotePlayer
  };
})();
