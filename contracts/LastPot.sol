// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984Minimal} from "./IERC7984Minimal.sol";

/// @title Last Pot
/// @notice When a company shuts down owing more than it has, every creditor is paid the same
///         percentage, without publishing what any one of them was owed.
///
/// Flow
///   1. create   the company lists creditors (public) and what it owes each (encrypted)
///   2. confirm  each creditor enters their own figure (encrypted)
///   3. object   creditors can object to names they do not recognise
///   4. lock     anyone, once the windows close: totals and match results become decryptable
///   5. settle   anyone, with Zama's decryption proof: the rate is fixed for everybody
///   6. payNext  anyone: pays the next creditors in list order, all at the same rate
///   7. resolve  the arbiter decides held claims; their share was reserved, never given away
///   8. share    whatever rejected claims leave behind is shared among accepted creditors
///
/// There is deliberately no function that pays one chosen creditor, and none that lets the
/// company take money out before creditors have been paid.
contract LastPot is ZamaBscConfig {
    enum Phase { None, Open, Locked, Settled }
    enum Decision { None, CompanyFigure, CreditorFigure, Reject }

    struct Pot {
        address company;
        address arbiter;
        uint64 confirmBy;
        uint64 objectBy;
        Phase phase;
        uint8 paidCount;    // cursor for payNext
        uint8 heldOpen;     // held claims the arbiter has not decided yet
        uint8 shareRound;   // completed leftover rounds
        uint8 shareCursor;  // cursor inside the current leftover round
        bool remainderReturned;
        uint64 totalPot;    // public after settle
        uint64 totalClaims; // public after settle
        euint64 pot;        // encrypted until lock
        euint64 claims;     // encrypted until lock
        euint64 leftover;   // money set free by rejected or reduced claims
        euint64 roundPool;  // leftover being shared in the current round
        string name;
    }

    struct Claim {
        address creditor;
        bool confirmed;
        bool held;
        uint8 objections;
        Decision decision;
        euint64 companyFigure;
        euint64 creditorFigure; // capped, see CREDITOR_CAP_MULTIPLE
        euint64 counted;        // figure used in the total
        euint64 paid;
        ebool matches;
    }

    uint256 public constant MIN_CREDITORS = 3;
    uint256 public constant MAX_CREDITORS = 20;
    uint8 public constant OBJECTIONS_TO_HOLD = 2;
    uint8 public constant SHARE_ROUNDS = 3;
    /// @dev 1 billion tokens at 6 decimals. Keeps every sum far away from the uint64 limit.
    uint64 public constant MAX_CLAIM = 1e15;
    /// @dev A creditor's own figure counts for at most twice the company's, so that one absurd
    ///      claim cannot dilute everybody else.
    uint64 public constant CREDITOR_CAP_MULTIPLE = 2;

    IERC7984Minimal public immutable token;
    uint64 public immutable minWindow;

    uint256 public potCount;
    mapping(uint256 => Pot) private _pots;
    mapping(uint256 => Claim[]) private _claims;
    mapping(uint256 => mapping(address => uint256)) private _indexPlusOne;
    mapping(uint256 => mapping(uint256 => mapping(address => bool))) public hasObjected;

    event PotCreated(uint256 indexed potId, address indexed company, address indexed arbiter, string name);
    event CreditorListed(uint256 indexed potId, uint256 index, address indexed creditor);
    event Funded(uint256 indexed potId, address indexed from);
    event Confirmed(uint256 indexed potId, uint256 index);
    event Objected(uint256 indexed potId, uint256 index, address indexed by, string reason);
    event Locked(uint256 indexed potId);
    event Settled(uint256 indexed potId, uint64 totalPot, uint64 totalClaims, uint8 held);
    event Paid(uint256 indexed potId, uint256 index, address indexed creditor);
    event Resolved(uint256 indexed potId, uint256 index, Decision decision);
    event LeftoverShared(uint256 indexed potId, uint8 round);
    event RemainderReturned(uint256 indexed potId);

    error WrongPhase();
    error WindowOpen();
    error WindowClosed();
    error BadWindow();
    error BadCreditorCount();
    error BadCreditor(address creditor);
    error BadArbiter();
    error NotAllowed();
    error AlreadyDone();
    error NotHeld();
    error StillPending();
    error BadProofLength();

    constructor(IERC7984Minimal token_, uint64 minWindow_) {
        token = token_;
        minWindow = minWindow_;
    }

    // ---------------------------------------------------------------- 1. create and fund

    /// @param figures one encrypted amount per creditor, all covered by one input proof
    function createPot(
        string calldata name,
        address arbiter,
        uint64 confirmBy,
        uint64 objectBy,
        address[] calldata creditors,
        externalEuint64[] calldata figures,
        bytes calldata inputProof
    ) external returns (uint256 potId) {
        uint256 n = creditors.length;
        if (n < MIN_CREDITORS || n > MAX_CREDITORS || n != figures.length) revert BadCreditorCount();
        if (arbiter == address(0) || arbiter == msg.sender) revert BadArbiter();
        if (confirmBy < block.timestamp + minWindow || objectBy < confirmBy + minWindow) revert BadWindow();

        potId = ++potCount;
        Pot storage p = _pots[potId];
        p.company = msg.sender;
        p.arbiter = arbiter;
        p.confirmBy = confirmBy;
        p.objectBy = objectBy;
        p.phase = Phase.Open;
        p.name = name;
        p.pot = FHE.asEuint64(0);
        FHE.allowThis(p.pot);
        FHE.allow(p.pot, msg.sender);
        emit PotCreated(potId, msg.sender, arbiter, name);

        for (uint256 i = 0; i < n; i++) {
            _list(potId, p, creditors[i], FHE.fromExternal(figures[i], inputProof));
        }
    }

    /// @notice Add someone who was left out. The arbiter can do this too, so a company cannot
    ///         simply omit a creditor.
    function addCreditor(uint256 potId, address creditor, externalEuint64 figure, bytes calldata inputProof) external {
        Pot storage p = _open(potId);
        if (msg.sender != p.company && msg.sender != p.arbiter) revert NotAllowed();
        if (block.timestamp >= p.confirmBy) revert WindowClosed();
        if (_claims[potId].length >= MAX_CREDITORS) revert BadCreditorCount();
        _list(potId, p, creditor, FHE.fromExternal(figure, inputProof));
    }

    /// @notice Put money in. The caller must first make this contract an operator on the token.
    ///         Money cannot come back out except through payNext, resolve and share.
    function fund(uint256 potId, externalEuint64 amount, bytes calldata inputProof) external {
        Pot storage p = _open(potId);
        euint64 value = FHE.min(FHE.fromExternal(amount, inputProof), MAX_CLAIM);
        FHE.allowTransient(value, address(token));
        // The token returns what actually moved, which is zero when the balance is too low.
        euint64 moved = token.confidentialTransferFrom(msg.sender, address(this), value);
        p.pot = FHE.add(p.pot, moved);
        FHE.allowThis(p.pot);
        FHE.allow(p.pot, p.company);
        emit Funded(potId, msg.sender);
    }

    // ---------------------------------------------------------------- 2. confirm

    /// @notice A creditor enters what they are owed. It can be entered once.
    function confirm(uint256 potId, externalEuint64 figure, bytes calldata inputProof) external {
        Pot storage p = _open(potId);
        if (block.timestamp >= p.confirmBy) revert WindowClosed();
        Claim storage c = _claims[potId][_indexOf(potId, msg.sender)];
        if (c.confirmed) revert AlreadyDone();

        // companyFigure is at most MAX_CLAIM, so doubling it cannot overflow.
        euint64 cap = FHE.mul(c.companyFigure, CREDITOR_CAP_MULTIPLE);
        euint64 mine = FHE.min(FHE.fromExternal(figure, inputProof), cap);

        c.confirmed = true;
        c.creditorFigure = mine;
        c.matches = FHE.eq(mine, c.companyFigure);
        c.counted = FHE.max(mine, c.companyFigure);
        FHE.allowThis(c.creditorFigure);
        FHE.allow(c.creditorFigure, msg.sender);
        FHE.allowThis(c.matches);
        FHE.allow(c.matches, msg.sender);
        FHE.allow(c.matches, p.company);
        FHE.allowThis(c.counted);
        emit Confirmed(potId, _indexPlusOne[potId][msg.sender] - 1);
    }

    // ---------------------------------------------------------------- 3. object

    /// @notice Only listed creditors can object, once per name. Two objections hold a claim for
    ///         the arbiter. A held claim keeps its reserved share, so nobody gains by objecting.
    function object(uint256 potId, uint256 index, string calldata reason) external {
        Pot storage p = _open(potId);
        if (block.timestamp >= p.objectBy) revert WindowClosed();
        if (_indexOf(potId, msg.sender) == index) revert NotAllowed();
        if (hasObjected[potId][index][msg.sender]) revert AlreadyDone();
        hasObjected[potId][index][msg.sender] = true;
        _claims[potId][index].objections++;
        emit Objected(potId, index, msg.sender, reason);
    }

    // ---------------------------------------------------------------- 4. lock and 5. settle

    /// @notice Closes the pot. Two totals and one match bit per confirmed claim become public.
    ///         Individual figures do not.
    function lock(uint256 potId) external {
        Pot storage p = _open(potId);
        if (block.timestamp < p.objectBy) revert WindowOpen();
        Claim[] storage list = _claims[potId];

        euint64[] memory counted = new euint64[](list.length);
        for (uint256 i = 0; i < list.length; i++) {
            counted[i] = list[i].counted;
            if (list[i].confirmed) FHE.makePubliclyDecryptable(list[i].matches);
        }
        p.claims = FHE.sum(counted);
        FHE.allowThis(p.claims);
        FHE.makePubliclyDecryptable(p.claims);
        FHE.makePubliclyDecryptable(p.pot);
        p.phase = Phase.Locked;
        emit Locked(potId);
    }

    /// @notice The handles to decrypt for settle, in order: pot, claims, then one match bit per
    ///         confirmed claim.
    function settleHandles(uint256 potId) public view returns (bytes32[] memory handles) {
        Pot storage p = _pots[potId];
        Claim[] storage list = _claims[potId];
        uint256 n = 2;
        for (uint256 i = 0; i < list.length; i++) if (list[i].confirmed) n++;
        handles = new bytes32[](n);
        handles[0] = FHE.toBytes32(p.pot);
        handles[1] = FHE.toBytes32(p.claims);
        n = 2;
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i].confirmed) handles[n++] = FHE.toBytes32(list[i].matches);
        }
    }

    /// @param cleartexts ABI-encoded decrypted values, in the order of settleHandles
    /// @param proof      signatures from Zama's key management system
    function settle(uint256 potId, bytes calldata cleartexts, bytes calldata proof) external {
        Pot storage p = _pots[potId];
        if (p.phase != Phase.Locked) revert WrongPhase();
        bytes32[] memory handles = settleHandles(potId);
        if (cleartexts.length != handles.length * 32) revert BadProofLength();
        FHE.checkSignatures(handles, cleartexts, proof);

        p.totalPot = uint64(uint256(bytes32(cleartexts[0:32])));
        p.totalClaims = uint64(uint256(bytes32(cleartexts[32:64])));
        p.phase = Phase.Settled;

        Claim[] storage list = _claims[potId];
        uint256 word = 2;
        uint8 held;
        for (uint256 i = 0; i < list.length; i++) {
            Claim storage c = list[i];
            bool ok = c.confirmed && c.objections < OBJECTIONS_TO_HOLD;
            if (c.confirmed) {
                if (uint256(bytes32(cleartexts[word * 32:(word + 1) * 32])) == 0) ok = false;
                word++;
            }
            if (!ok) {
                c.held = true;
                held++;
                // The arbiter needs both figures, but only for claims that are actually held.
                FHE.allow(c.companyFigure, p.arbiter);
                if (c.confirmed) FHE.allow(c.creditorFigure, p.arbiter);
            }
        }
        p.heldOpen = held;
        p.leftover = FHE.asEuint64(p.totalPot > p.totalClaims ? p.totalPot - p.totalClaims : 0);
        FHE.allowThis(p.leftover);
        emit Settled(potId, p.totalPot, p.totalClaims, held);
    }

    // ---------------------------------------------------------------- 6. pay

    /// @notice Pays the next `count` creditors in list order. Anyone can call it, nobody can
    ///         choose who is next, and the rate is identical for all of them.
    function payNext(uint256 potId, uint8 count) external {
        Pot storage p = _settled(potId);
        Claim[] storage list = _claims[potId];
        if (p.paidCount >= list.length) revert AlreadyDone();
        while (count > 0 && p.paidCount < list.length) {
            uint256 i = p.paidCount++;
            count--;
            if (!list[i].held) _pay(potId, p, list[i], i, _shareOf(p, list[i].counted));
        }
    }

    // ---------------------------------------------------------------- 7. resolve

    /// @notice The arbiter decides a held claim. It is paid at the same rate as everyone else.
    function resolve(uint256 potId, uint256 index, Decision decision) external {
        Pot storage p = _settled(potId);
        if (msg.sender != p.arbiter) revert NotAllowed();
        Claim storage c = _claims[potId][index];
        if (!c.held) revert NotHeld();
        if (c.decision != Decision.None) revert AlreadyDone();
        if (decision == Decision.None) revert NotAllowed();
        if (decision == Decision.CreditorFigure && !c.confirmed) revert NotAllowed();

        c.decision = decision;
        p.heldOpen--;
        euint64 reserved = _shareOf(p, c.counted);
        if (decision == Decision.Reject) {
            p.leftover = FHE.add(p.leftover, reserved);
        } else {
            c.counted = decision == Decision.CompanyFigure ? c.companyFigure : c.creditorFigure;
            euint64 due = _shareOf(p, c.counted);
            p.leftover = FHE.add(p.leftover, FHE.sub(reserved, due));
            _pay(potId, p, c, index, due);
        }
        FHE.allowThis(p.leftover);
        emit Resolved(potId, index, decision);
    }

    // ---------------------------------------------------------------- 8. share the leftover

    /// @notice Shares what rejected claims left behind, pro rata, among accepted creditors.
    ///         Nobody can receive more than their claim. Amounts stay encrypted throughout.
    /// @dev    The public total still includes rejected claims, because publishing a corrected one
    ///         would reveal the rejected figure. Each round therefore shares most of the leftover,
    ///         and three rounds bring it close to zero.
    function shareNext(uint256 potId, uint8 count) external {
        Pot storage p = _settled(potId);
        Claim[] storage list = _claims[potId];
        if (p.heldOpen != 0 || p.paidCount < list.length) revert StillPending();
        if (p.totalPot >= p.totalClaims || p.shareRound >= SHARE_ROUNDS) revert AlreadyDone();

        if (p.shareCursor == 0) {
            p.roundPool = p.leftover;
            FHE.allowThis(p.roundPool);
        }
        while (count > 0 && p.shareCursor < list.length) {
            uint256 i = p.shareCursor++;
            count--;
            Claim storage c = list[i];
            if (c.decision == Decision.Reject) continue;
            euint64 bonus = FHE.min(
                FHE.mulDiv(p.roundPool, c.counted, p.totalClaims),
                FHE.sub(c.counted, c.paid)
            );
            p.leftover = FHE.sub(p.leftover, bonus);
            FHE.allowThis(p.leftover);
            _pay(potId, p, c, i, bonus);
        }
        if (p.shareCursor == list.length) {
            p.shareCursor = 0;
            p.shareRound++;
            emit LeftoverShared(potId, p.shareRound);
        }
    }

    /// @notice Sends what is left to the company, but only when everybody was paid in full or
    ///         every leftover round is finished.
    function returnRemainder(uint256 potId) external {
        Pot storage p = _settled(potId);
        if (p.heldOpen != 0 || p.paidCount < _claims[potId].length) revert StillPending();
        if (p.totalPot < p.totalClaims && p.shareRound < SHARE_ROUNDS) revert StillPending();
        p.remainderReturned = true;
        euint64 rest = p.leftover;
        p.leftover = FHE.asEuint64(0);
        FHE.allowThis(p.leftover);
        FHE.allowTransient(rest, address(token));
        token.confidentialTransfer(p.company, rest);
        emit RemainderReturned(potId);
    }

    // ---------------------------------------------------------------- views

    struct PotView {
        address company;
        address arbiter;
        uint64 confirmBy;
        uint64 objectBy;
        Phase phase;
        uint8 paidCount;
        uint8 heldOpen;
        uint8 shareRound;
        bool remainderReturned;
        uint64 totalPot;
        uint64 totalClaims;
        bytes32 pot;
        string name;
    }

    struct ClaimView {
        address creditor;
        bool confirmed;
        bool held;
        uint8 objections;
        Decision decision;
        bytes32 companyFigure;
        bytes32 creditorFigure;
        bytes32 paid;
        bytes32 matches;
    }

    function getPot(uint256 potId) external view returns (PotView memory) {
        Pot storage p = _pots[potId];
        return PotView(
            p.company, p.arbiter, p.confirmBy, p.objectBy, p.phase, p.paidCount, p.heldOpen,
            p.shareRound, p.remainderReturned, p.totalPot, p.totalClaims, euint64.unwrap(p.pot), p.name
        );
    }

    /// @notice Handles only. Reading a value needs permission from the encrypted access list.
    function getClaims(uint256 potId) external view returns (ClaimView[] memory out) {
        Claim[] storage list = _claims[potId];
        out = new ClaimView[](list.length);
        for (uint256 i = 0; i < list.length; i++) {
            Claim storage c = list[i];
            out[i] = ClaimView(
                c.creditor, c.confirmed, c.held, c.objections, c.decision,
                euint64.unwrap(c.companyFigure), euint64.unwrap(c.creditorFigure),
                euint64.unwrap(c.paid), ebool.unwrap(c.matches)
            );
        }
    }

    // ---------------------------------------------------------------- internals

    function _open(uint256 potId) private view returns (Pot storage p) {
        p = _pots[potId];
        if (p.phase != Phase.Open) revert WrongPhase();
    }

    function _settled(uint256 potId) private view returns (Pot storage p) {
        p = _pots[potId];
        if (p.phase != Phase.Settled) revert WrongPhase();
    }

    function _indexOf(uint256 potId, address who) private view returns (uint256) {
        uint256 k = _indexPlusOne[potId][who];
        if (k == 0) revert NotAllowed();
        return k - 1;
    }

    function _list(uint256 potId, Pot storage p, address creditor, euint64 figure) private {
        if (
            creditor == address(0) || creditor == address(this) || creditor == p.company ||
            creditor == p.arbiter || _indexPlusOne[potId][creditor] != 0
        ) revert BadCreditor(creditor);
        Claim storage c = _claims[potId].push();
        _indexPlusOne[potId][creditor] = _claims[potId].length;
        c.creditor = creditor;
        c.companyFigure = FHE.min(figure, MAX_CLAIM);
        c.counted = c.companyFigure;
        FHE.allowThis(c.companyFigure);
        FHE.allow(c.companyFigure, p.company);
        // The creditor can read what the company says it owes them.
        FHE.allow(c.companyFigure, creditor);
        emit CreditorListed(potId, _claims[potId].length - 1, creditor);
    }

    /// @dev amount * pot / claims, or the full amount when the pot covers everything
    function _shareOf(Pot storage p, euint64 amount) private returns (euint64) {
        if (p.totalPot >= p.totalClaims) return amount;
        return FHE.mulDiv(amount, p.totalPot, p.totalClaims);
    }

    function _pay(uint256 potId, Pot storage p, Claim storage c, uint256 index, euint64 amount) private {
        c.paid = FHE.isInitialized(c.paid) ? FHE.add(c.paid, amount) : amount;
        FHE.allowThis(c.paid);
        FHE.allow(c.paid, c.creditor);
        FHE.allow(c.paid, p.company);
        FHE.allowTransient(amount, address(token));
        token.confidentialTransfer(c.creditor, amount);
        emit Paid(potId, index, c.creditor);
    }
}
