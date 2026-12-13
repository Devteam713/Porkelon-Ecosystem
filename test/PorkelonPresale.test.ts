import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

// PorkelonPresale: existing-PORK allocation model (no minting), native
// MATIC + USDT (6-dec) payment, instant delivery.
// Quoted defaults under test: 100,000 PORK per MATIC and per USDT,
// 500M cap, 0.1-5 MATIC per buy, 10M per-wallet cap, 30-day window.
describe("PorkelonPresale", function () {
  let deployer: any, buyer: any, buyer2: any, fundsWallet: any;
  let pork: any, usdt: any, presale: any;

  const RATE = 100_000n; // whole PORK per whole MATIC / USDT
  const CAP = ethers.parseUnits("500000000", 18); // 500M PORK
  const PER_WALLET = ethers.parseUnits("10000000", 18); // 10M PORK
  const MIN_MATIC = ethers.parseEther("0.1");
  const MAX_MATIC = ethers.parseEther("5");
  const MIN_USDT = 100_000n; // 0.1 USDT in 6-dec units
  const MAX_USDT = 5_000_000n; // 5 USDT in 6-dec units
  const DAY = 86400;

  async function deployPresale(overrides: any = {}) {
    const now = await time.latest();
    const start = overrides.startTime ?? now - 60;
    const end = overrides.endTime ?? start + 30 * DAY;
    const Factory = await ethers.getContractFactory("PorkelonPresale");
    const c = await Factory.deploy({
      pork: overrides.pork ?? pork.target,
      usdt: overrides.usdt ?? usdt.target,
      wallet: overrides.wallet ?? fundsWallet.address,
      maticRate: overrides.maticRate ?? RATE,
      usdtRate: overrides.usdtRate ?? RATE,
      cap: overrides.cap ?? CAP,
      minPurchaseMatic: overrides.minPurchaseMatic ?? MIN_MATIC,
      maxPurchaseMatic: overrides.maxPurchaseMatic ?? MAX_MATIC,
      minPurchaseUsdt: overrides.minPurchaseUsdt ?? MIN_USDT,
      maxPurchaseUsdt: overrides.maxPurchaseUsdt ?? MAX_USDT,
      perWalletCap: overrides.perWalletCap ?? PER_WALLET,
      startTime: start,
      endTime: end,
    });
    await c.waitForDeployment();
    return c;
  }

  beforeEach(async function () {
    [deployer, buyer, buyer2, fundsWallet] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("MockERC20");
    pork = await MockERC20.deploy("Porkelon", "PORK");
    await pork.waitForDeployment();
    // Mock is 18-dec internally, but the presale treats USDT amounts as
    // 6-dec units; balances below are minted in those same units.
    usdt = await MockERC20.deploy("Tether USD", "USDT");
    await usdt.waitForDeployment();

    presale = await deployPresale();

    // Fund the presale allocation (the deploy-time step Erik must do
    // with real PORK) and give buyers USDT.
    await pork.mint(deployer.address, CAP);
    await pork.transfer(presale.target, CAP);
    await usdt.mint(buyer.address, 1_000_000_000n); // 1,000 USDT (6-dec units)
    await usdt.mint(buyer2.address, 1_000_000_000n);
  });

  it("quotes exact amounts: 1 MATIC and 1 USDT each buy 100,000 PORK", async function () {
    expect(await presale.getPorkForMatic(ethers.parseEther("1"))).to.equal(
      ethers.parseUnits("100000", 18)
    );
    expect(await presale.getPorkForUsdt(1_000_000n)).to.equal(
      ethers.parseUnits("100000", 18)
    );
    expect(await presale.getPorkForMatic(ethers.parseEther("0.1"))).to.equal(
      ethers.parseUnits("10000", 18)
    );
    expect(await presale.remainingCap()).to.equal(CAP);
    expect(await presale.isActive()).to.equal(true);
  });

  it("buys with MATIC: instant PORK delivery, MATIC forwarded to wallet", async function () {
    const walletBefore = await ethers.provider.getBalance(fundsWallet.address);
    await expect(
      presale.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") })
    )
      .to.emit(presale, "Purchased")
      .withArgs(
        buyer.address,
        ethers.parseEther("1"),
        0n,
        ethers.parseUnits("100000", 18)
      );
    expect(await pork.balanceOf(buyer.address)).to.equal(
      ethers.parseUnits("100000", 18)
    );
    expect(await ethers.provider.getBalance(fundsWallet.address)).to.equal(
      walletBefore + ethers.parseEther("1")
    );
    expect(await presale.totalSold()).to.equal(ethers.parseUnits("100000", 18));
    expect(await presale.purchased(buyer.address)).to.equal(
      ethers.parseUnits("100000", 18)
    );
  });

  it("buys with USDT: instant PORK delivery, USDT forwarded to wallet", async function () {
    await usdt.connect(buyer).approve(presale.target, 2_000_000n);
    await expect(presale.connect(buyer).buyWithUsdt(2_000_000n)) // 2 USDT
      .to.emit(presale, "Purchased")
      .withArgs(buyer.address, 0n, 2_000_000n, ethers.parseUnits("200000", 18));
    expect(await pork.balanceOf(buyer.address)).to.equal(
      ethers.parseUnits("200000", 18)
    );
    expect(await usdt.balanceOf(fundsWallet.address)).to.equal(2_000_000n);
  });

  it("reverts below-min and above-max on both paths", async function () {
    await expect(
      presale.connect(buyer).buyWithMatic({ value: ethers.parseEther("0.09") })
    ).to.be.revertedWith("PorkelonPresale: below min MATIC");
    await expect(
      presale.connect(buyer).buyWithMatic({ value: ethers.parseEther("5.1") })
    ).to.be.revertedWith("PorkelonPresale: above max MATIC");

    await usdt.connect(buyer).approve(presale.target, 10_000_000n);
    await expect(presale.connect(buyer).buyWithUsdt(99_999n)).to.be.revertedWith(
      "PorkelonPresale: below min USDT"
    );
    await expect(presale.connect(buyer).buyWithUsdt(5_000_001n)).to.be.revertedWith(
      "PorkelonPresale: above max USDT"
    );
  });

  it("enforces the per-wallet cap across multiple buys", async function () {
    const small = await deployPresale({
      perWalletCap: ethers.parseUnits("150000", 18),
    });
    await pork.mint(deployer.address, CAP);
    await pork.transfer(small.target, ethers.parseUnits("1000000", 18));

    await small.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") }); // 100k
    await expect(
      small.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") }) // +100k > 150k
    ).to.be.revertedWith("PorkelonPresale: per-wallet cap exceeded");
    // A different wallet is unaffected.
    await small.connect(buyer2).buyWithMatic({ value: ethers.parseEther("1") });
    expect(await pork.balanceOf(buyer2.address)).to.equal(
      ethers.parseUnits("100000", 18)
    );
  });

  it("enforces the total cap", async function () {
    const small = await deployPresale({
      cap: ethers.parseUnits("150000", 18),
      perWalletCap: ethers.parseUnits("150000", 18),
    });
    await pork.mint(deployer.address, CAP);
    await pork.transfer(small.target, ethers.parseUnits("1000000", 18));

    await small.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") }); // 100k
    await expect(
      small.connect(buyer2).buyWithMatic({ value: ethers.parseEther("1") }) // 200k > 150k cap
    ).to.be.revertedWith("PorkelonPresale: total cap exceeded");
    expect(await small.remainingCap()).to.equal(ethers.parseUnits("50000", 18));
  });

  it("reverts before start and after end; launchPresaleNow starts it", async function () {
    const now = await time.latest();
    const future = await deployPresale({
      startTime: now + 7 * DAY,
      endTime: now + 37 * DAY,
    });
    await pork.mint(deployer.address, CAP);
    await pork.transfer(future.target, ethers.parseUnits("1000000", 18));

    expect(await future.isActive()).to.equal(false);
    await expect(
      future.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") })
    ).to.be.revertedWith("PorkelonPresale: not started");

    await future.launchPresaleNow();
    expect(await future.isActive()).to.equal(true);
    await future.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") });

    await time.increaseTo(now + 37 * DAY + 1);
    expect(await future.isActive()).to.equal(false);
    await expect(
      future.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") })
    ).to.be.revertedWith("PorkelonPresale: ended");
  });

  it("reverts when the PORK allocation is insufficient", async function () {
    const unfunded = await deployPresale(); // no allocation transferred
    await expect(
      unfunded.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") })
    ).to.be.revertedWith("PorkelonPresale: insufficient PORK allocation");

    await usdt.connect(buyer).approve(unfunded.target, 1_000_000n);
    await expect(unfunded.connect(buyer).buyWithUsdt(1_000_000n)).to.be.revertedWith(
      "PorkelonPresale: insufficient PORK allocation"
    );
    // Buyer kept their USDT.
    expect(await usdt.balanceOf(buyer.address)).to.equal(1_000_000_000n);
  });

  it("owner cannot recover allocation mid-sale; can after end", async function () {
    await presale.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") });
    await expect(presale.recoverUnsoldTokens()).to.be.revertedWith(
      "PorkelonPresale: sale not ended"
    );

    const end = Number(await presale.endTime());
    await time.increaseTo(end + 1);
    const ownerBefore = await pork.balanceOf(deployer.address);
    await expect(presale.recoverUnsoldTokens())
      .to.emit(presale, "UnsoldRecovered")
      .withArgs(deployer.address, CAP - ethers.parseUnits("100000", 18));
    expect(await pork.balanceOf(deployer.address)).to.equal(
      ownerBefore + CAP - ethers.parseUnits("100000", 18)
    );
    expect(await pork.balanceOf(presale.target)).to.equal(0n);
  });

  it("pause blocks buys on both paths; unpause restores them", async function () {
    await presale.pause();
    await expect(
      presale.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") })
    ).to.be.revertedWithCustomError(presale, "EnforcedPause");
    await usdt.connect(buyer).approve(presale.target, 1_000_000n);
    await expect(presale.connect(buyer).buyWithUsdt(1_000_000n)).to.be.revertedWithCustomError(
      presale,
      "EnforcedPause"
    );

    await presale.unpause();
    await presale.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") });
    expect(await pork.balanceOf(buyer.address)).to.equal(
      ethers.parseUnits("100000", 18)
    );
  });

  it("setWallet redirects proceeds; withdrawStuckTokens rescues non-PORK only", async function () {
    await presale.setWallet(buyer2.address);
    const before = await ethers.provider.getBalance(buyer2.address);
    await presale.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") });
    expect(await ethers.provider.getBalance(buyer2.address)).to.equal(
      before + ethers.parseEther("1")
    );
    await expect(presale.setWallet(ethers.ZeroAddress)).to.be.revertedWith(
      "PorkelonPresale: zero wallet address"
    );

    await usdt.connect(buyer).transfer(presale.target, 123_456n);
    await presale.withdrawStuckTokens(usdt.target);
    expect(await usdt.balanceOf(deployer.address)).to.equal(123_456n);
    await expect(presale.withdrawStuckTokens(pork.target)).to.be.revertedWith(
      "PorkelonPresale: use recoverUnsoldTokens"
    );
  });

  it("rejects invalid constructor parameters", async function () {
    await expect(deployPresale({ wallet: ethers.ZeroAddress })).to.be.revertedWith(
      "PorkelonPresale: zero wallet address"
    );
    await expect(deployPresale({ maticRate: 0n })).to.be.revertedWith(
      "PorkelonPresale: zero MATIC rate"
    );
    const now = await time.latest();
    await expect(
      deployPresale({ startTime: now + 100, endTime: now + 50 })
    ).to.be.revertedWith("PorkelonPresale: start must be before end");
    await expect(
      deployPresale({ minPurchaseMatic: ethers.parseEther("6") })
    ).to.be.revertedWith("PorkelonPresale: MATIC min > max");
  });

  // ------------------------------------------------------------------
  // Audit-fix regressions (2026-12-13 internal audit, fix-first list)
  // ------------------------------------------------------------------

  it("Anchor A parameters: 1 POL buys 6,298 PORK, 1 USDT buys 100,000", async function () {
    const anchorA = await deployPresale({ maticRate: 6298n, usdtRate: 100_000n });
    await pork.mint(deployer.address, CAP);
    await pork.transfer(anchorA.target, ethers.parseUnits("1000000", 18));

    expect(await anchorA.getPorkForMatic(ethers.parseEther("1"))).to.equal(
      ethers.parseUnits("6298", 18)
    );
    expect(await anchorA.getPorkForUsdt(1_000_000n)).to.equal(
      ethers.parseUnits("100000", 18)
    );
    await anchorA.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") });
    expect(await pork.balanceOf(buyer.address)).to.equal(
      ethers.parseUnits("6298", 18)
    );
    await usdt.connect(buyer).approve(anchorA.target, 1_000_000n);
    await anchorA.connect(buyer).buyWithUsdt(1_000_000n);
    expect(await pork.balanceOf(buyer.address)).to.equal(
      ethers.parseUnits("106298", 18)
    );
  });

  it("M-1: fee-taking PORK reverts the buy instead of shorting the buyer", async function () {
    const MockTaxToken = await ethers.getContractFactory("MockTaxToken");
    const taxPork = await MockTaxToken.deploy(
      "Porkelon",
      "PORK",
      ethers.parseUnits("1000000000", 18),
      deployer.address,
      100 // 1% transfer tax
    );
    await taxPork.waitForDeployment();
    const feePresale = await deployPresale({ pork: taxPork.target });
    // Funding itself is taxed: 500M sent, 495M lands (audit PoC-1).
    await taxPork.transfer(feePresale.target, CAP);
    expect(await taxPork.balanceOf(feePresale.target)).to.equal(
      ethers.parseUnits("495000000", 18)
    );

    await usdt.connect(buyer).approve(feePresale.target, 1_000_000n);
    await expect(feePresale.connect(buyer).buyWithUsdt(1_000_000n)).to.be.revertedWith(
      "PorkelonPresale: PORK delivery shortfall"
    );
    // Atomic: buyer kept USDT, nothing recorded as sold.
    expect(await usdt.balanceOf(buyer.address)).to.equal(1_000_000_000n);
    expect(await feePresale.totalSold()).to.equal(0n);
    expect(await taxPork.balanceOf(buyer.address)).to.equal(0n);

    await expect(
      feePresale.connect(buyer).buyWithMatic({ value: ethers.parseEther("1") })
    ).to.be.revertedWith("PorkelonPresale: PORK delivery shortfall");
    expect(await feePresale.totalSold()).to.equal(0n);
  });

  it("M-2: ownership transfer is two-step; renounce is disabled", async function () {
    await presale.transferOwnership(buyer2.address);
    // Not yet transferred: deployer is still owner, buyer2 is pending.
    expect(await presale.owner()).to.equal(deployer.address);
    expect(await presale.pendingOwner()).to.equal(buyer2.address);
    await expect(presale.connect(buyer2).pause()).to.be.revertedWithCustomError(
      presale,
      "OwnableUnauthorizedAccount"
    );

    await presale.connect(buyer2).acceptOwnership();
    expect(await presale.owner()).to.equal(buyer2.address);
    expect(await presale.pendingOwner()).to.equal(ethers.ZeroAddress);

    await expect(presale.connect(buyer2).renounceOwnership()).to.be.revertedWith(
      "PorkelonPresale: renounce disabled"
    );
    expect(await presale.owner()).to.equal(buyer2.address);
  });

  it("L-2: launchPresaleNow is launch-early only, once", async function () {
    // Default fixture already started: launching now must revert.
    await expect(presale.launchPresaleNow()).to.be.revertedWith(
      "PorkelonPresale: already started"
    );

    const now = await time.latest();
    const future = await deployPresale({
      startTime: now + 7 * DAY,
      endTime: now + 37 * DAY,
    });
    await future.launchPresaleNow(); // early launch: allowed
    const launchedAt = await future.startTime();
    await time.increase(3600);
    await expect(future.launchPresaleNow()).to.be.revertedWith(
      "PorkelonPresale: already started"
    );
    expect(await future.startTime()).to.equal(launchedAt);
  });

  it("L-3: constructor rejects pork==usdt, zero minimums, per-wallet > cap", async function () {
    await expect(deployPresale({ usdt: pork.target })).to.be.revertedWith(
      "PorkelonPresale: PORK and USDT must differ"
    );
    await expect(deployPresale({ minPurchaseMatic: 0n })).to.be.revertedWith(
      "PorkelonPresale: zero min MATIC purchase"
    );
    await expect(deployPresale({ minPurchaseUsdt: 0n })).to.be.revertedWith(
      "PorkelonPresale: zero min USDT purchase"
    );
    await expect(
      deployPresale({ cap: ethers.parseUnits("1000", 18) })
    ).to.be.revertedWith("PorkelonPresale: per-wallet cap exceeds total cap");
  });

  it("L-5: isActive reflects pause/allocation; sellable is the honest amount", async function () {
    const unfunded = await deployPresale();
    expect(await unfunded.isActive()).to.equal(false);
    expect(await unfunded.sellable()).to.equal(0n);
    expect(await unfunded.remainingCap()).to.equal(CAP); // headroom only

    // Partially funded: sellable tracks the balance, not the cap.
    await pork.mint(deployer.address, CAP);
    await pork.transfer(unfunded.target, ethers.parseUnits("50000", 18));
    expect(await unfunded.sellable()).to.equal(ethers.parseUnits("50000", 18));
    expect(await unfunded.isActive()).to.equal(true);

    await presale.pause();
    expect(await presale.isActive()).to.equal(false);
    await presale.unpause();
    expect(await presale.isActive()).to.equal(true);
    expect(await presale.sellable()).to.equal(CAP);
  });
});
