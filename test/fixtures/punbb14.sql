-- Synthetic PunBB 1.4 dump for tests (not real data)
-- MariaDB dump 10.19
/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET NAMES utf8mb4 */;

DROP TABLE IF EXISTS `pun_config`;
CREATE TABLE `pun_config` (
  `conf_name` varchar(255) NOT NULL DEFAULT '',
  `conf_value` text DEFAULT NULL,
  PRIMARY KEY (`conf_name`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8mb3;
LOCK TABLES `pun_config` WRITE;
INSERT INTO `pun_config` VALUES ('o_cur_version','1.4.4'),('o_board_title','Test Board'),('o_board_desc','<p>Desc &amp; more</p>'),('o_announcement','1'),('o_announcement_message','Hello <b>all</b>'),('o_regs_allow','1'),('o_default_user_group','3'),('o_avatars','1'),('o_avatars_dir','img/avatars');
UNLOCK TABLES;

CREATE TABLE `pun_extensions` (
  `id` varchar(150) NOT NULL DEFAULT '',
  `title` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=MyISAM;

CREATE TABLE `pun_groups` (
  `g_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `g_title` varchar(50) NOT NULL DEFAULT '',
  `g_user_title` varchar(50) DEFAULT NULL,
  `g_moderator` tinyint(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (`g_id`)
) ENGINE=MyISAM;
INSERT INTO `pun_groups` (`g_id`, `g_title`, `g_user_title`, `g_moderator`) VALUES (1,'Administrators','Administrator',0),(2,'Guest',NULL,0),(3,'Members',NULL,0),(4,'Moderators','Moderator',1),(5,'Beta testers',NULL,0);

CREATE TABLE `pun_users` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `group_id` int(10) unsigned NOT NULL DEFAULT 3,
  `username` varchar(200) NOT NULL DEFAULT '',
  `password` varchar(40) NOT NULL DEFAULT '',
  `salt` varchar(12) DEFAULT NULL,
  `email` varchar(80) NOT NULL DEFAULT '',
  `title` varchar(50) DEFAULT NULL,
  `url` varchar(100) DEFAULT NULL,
  `signature` text DEFAULT NULL,
  `auto_notify` tinyint(1) NOT NULL DEFAULT 0,
  `language` varchar(25) NOT NULL DEFAULT 'English',
  `num_posts` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `registered` int(10) unsigned NOT NULL DEFAULT 0,
  `registration_ip` varchar(39) NOT NULL DEFAULT '0.0.0.0',
  `last_visit` int(10) unsigned NOT NULL DEFAULT 0,
  `admin_note` varchar(30) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `pun_users_registered_idx` (`registered`)
) ENGINE=MyISAM;
INSERT INTO `pun_users` VALUES (1,2,'Guest','Guest',NULL,'Guest',NULL,NULL,NULL,0,'English',0,0,'0.0.0.0',0,NULL);
INSERT INTO `pun_users` VALUES (2,1,'admin','5baa61e4c9b93f3f0682250b6cf8331b7ee68fd8',NULL,'admin@example.org','Administrator',NULL,NULL,0,'English',0,1200000000,'10.0.0.1',1300000000,NULL);
INSERT INTO `pun_users` VALUES (3,3,'alice','83c1ec6c5b06988f3840e998dd980a3e4d5a86a1','abcdefghijkl','alice@example.org','Senior engineer',NULL,'Thanks!',1,'Czech',5,1200000100,'10.0.0.2',1300000000,'ok'),(4,4,'bob','b1f97696534240e88ef94bda7ac49141df4bfdcd','mnopqrstuvwx','bob@example.org',NULL,'http://www.example.edu/bob',NULL,0,'English',3,1200000200,'10.0.0.3',1300000000,NULL);
INSERT INTO `pun_users` VALUES (5,3,'spammer','65596aece8ead4b14c78d52f2b88ec37',NULL,'spam@spam.example',NULL,'http://cheap-nike-outlet.example/','[url=http://cheap-nike-outlet.example/]Nike outlet[/url]',0,'English',1,1300000000,'10.0.0.4',1300000000,NULL);
INSERT INTO `pun_users` VALUES (6,3,'lurker','x',NULL,'lurker@example.org',NULL,NULL,NULL,0,'English',0,1250000000,'10.0.0.5',1250000000,NULL);
INSERT INTO `pun_users` VALUES (7,0,'neveractive','x',NULL,'inactive@example.org',NULL,NULL,NULL,0,'English',0,1250000000,'10.0.0.6',0,NULL);
INSERT INTO `pun_users` VALUES (8,3,'Alice','x',NULL,'ALICE@example.org',NULL,NULL,NULL,0,'English',0,4102444800,'10.0.0.7',0,NULL);
INSERT INTO `pun_users` VALUES (9,3,'bannedguy','x',NULL,'b@example.org',NULL,NULL,NULL,0,'English',1,1200000300,'10.0.0.8',0,NULL);
INSERT INTO `pun_users` VALUES (10,5,'JiÅ™Ã­','x',NULL,'jiri@example.org',NULL,NULL,NULL,0,'German',0,4102444800,'10.0.0.9',0,NULL);

CREATE TABLE `pun_categories` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `cat_name` varchar(80) NOT NULL DEFAULT 'New Category',
  `disp_position` int(10) NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`)
) ENGINE=MyISAM;
INSERT INTO `pun_categories` VALUES (1,'General',1);

CREATE TABLE `pun_forums` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `forum_name` varchar(80) NOT NULL DEFAULT 'New forum',
  `forum_desc` text DEFAULT NULL,
  `redirect_url` varchar(100) DEFAULT NULL,
  `num_topics` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `num_posts` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `disp_position` int(10) NOT NULL DEFAULT 0,
  `cat_id` int(10) unsigned NOT NULL DEFAULT 0,
  `moderators` text DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=MyISAM;
INSERT INTO `pun_forums` VALUES (1,'Support','Ask <i>anything</i>',NULL,99,99,1,1,'a:1:{s:5:\"alice\";i:3;}'),(2,'Old site','',  'http://example.org/',0,0,2,1,NULL),(3,'Staff only','Private',NULL,1,1,3,1,NULL);

CREATE TABLE `pun_forum_perms` (
  `group_id` int(10) NOT NULL DEFAULT 0,
  `forum_id` int(10) NOT NULL DEFAULT 0,
  `read_forum` tinyint(1) NOT NULL DEFAULT 1,
  `post_replies` tinyint(1) NOT NULL DEFAULT 1,
  `post_topics` tinyint(1) NOT NULL DEFAULT 1,
  PRIMARY KEY (`group_id`,`forum_id`)
) ENGINE=MyISAM;
INSERT INTO `pun_forum_perms` VALUES (2,3,0,0,0),(3,3,0,0,0),(5,3,1,1,1);

CREATE TABLE `pun_topics` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `poster` varchar(200) NOT NULL DEFAULT '',
  `subject` varchar(255) NOT NULL DEFAULT '',
  `posted` int(10) unsigned NOT NULL DEFAULT 0,
  `first_post_id` int(10) unsigned NOT NULL DEFAULT 0,
  `last_post` int(10) unsigned NOT NULL DEFAULT 0,
  `last_post_id` int(10) unsigned NOT NULL DEFAULT 0,
  `last_poster` varchar(200) DEFAULT NULL,
  `num_views` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `num_replies` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `closed` tinyint(1) NOT NULL DEFAULT 0,
  `sticky` tinyint(1) NOT NULL DEFAULT 0,
  `moved_to` int(10) unsigned DEFAULT NULL,
  `forum_id` int(10) unsigned NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`)
) ENGINE=MyISAM;
INSERT INTO `pun_topics` VALUES (10,'alice','Mesh error in Iâ€™ve model',1300000000,100,1300000300,102,'spammer',42,2,0,1,NULL,1),(11,'alice','Mesh error in Iâ€™ve model',1300000000,0,1300000000,0,'alice',0,0,0,0,10,1),(12,'bob','Secret plans',1300000000,104,1300000000,104,'bob',1,0,0,0,NULL,3),(13,'GuestName','Guest question',1300001000,103,1300001000,103,'GuestName',3,0,1,0,NULL,1),(14,'spammer','Cheap stuff',1300002000,105,1300002000,105,'spammer',0,0,0,0,NULL,1);

CREATE TABLE `pun_posts` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `poster` varchar(200) NOT NULL DEFAULT '',
  `poster_id` int(10) unsigned NOT NULL DEFAULT 1,
  `poster_ip` varchar(39) DEFAULT NULL,
  `poster_email` varchar(80) DEFAULT NULL,
  `message` text DEFAULT NULL,
  `hide_smilies` tinyint(1) NOT NULL DEFAULT 0,
  `posted` int(10) unsigned NOT NULL DEFAULT 0,
  `edited` int(10) unsigned DEFAULT NULL,
  `edited_by` varchar(200) DEFAULT NULL,
  `topic_id` int(10) unsigned NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`)
) ENGINE=MyISAM;
INSERT INTO `pun_posts` VALUES (100,'alice',3,'10.0.0.2',NULL,'Hi,\nIâ€™ve got a [b]mesh[/b] error; see [url=https://doi.org/10.1000/x]this paper[/url].\nIt\'s \"odd\" \\ really.',0,1300000000,1300000050,'alice',10),(101,'bob',4,'10.0.0.3',NULL,'[quote=alice]mesh error[/quote]\nTry this:\n[code]x = 1; -- not a comment\n[/code]\n[list][*]one[*]two[/list]',0,1300000100,NULL,NULL,10),(102,'spammer',5,'10.0.0.4',NULL,'Nice! [url=http://cheap-nike-outlet.example/]cheap nike outlet[/url]',0,1300000300,NULL,NULL,10);
INSERT INTO `pun_posts` VALUES (103,'GuestName',1,'10.0.0.9','g@example.org','Question from a guest with a ; semicolon and \'\'quotes\'\'',0,1300001000,NULL,NULL,13);
INSERT INTO `pun_posts` VALUES (104,'bob',4,'10.0.0.3',NULL,'Hidden',0,1300000000,NULL,NULL,12);
INSERT INTO `pun_posts` VALUES (105,'spammer',5,'10.0.0.4',NULL,'Buy now [url=http://casino.example/]online casino[/url]',0,1300002000,NULL,NULL,14),(106,'bannedguy',9,'10.0.0.8',NULL,'A real question about Engines',0,1300003000,NULL,NULL,13);

CREATE TABLE `pun_subscriptions` (
  `user_id` int(10) unsigned NOT NULL DEFAULT 0,
  `topic_id` int(10) unsigned NOT NULL DEFAULT 0,
  PRIMARY KEY (`user_id`,`topic_id`)
) ENGINE=MyISAM;
INSERT INTO `pun_subscriptions` VALUES (3,10),(4,10),(99,10),(3,77);

CREATE TABLE `pun_forum_subscriptions` (
  `user_id` int(10) unsigned NOT NULL DEFAULT 0,
  `forum_id` int(10) unsigned NOT NULL DEFAULT 0,
  PRIMARY KEY (`user_id`,`forum_id`)
) ENGINE=MyISAM;
INSERT INTO `pun_forum_subscriptions` VALUES (3,1),(3,3);

CREATE TABLE `pun_bans` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `username` varchar(200) DEFAULT NULL,
  `ip` varchar(255) DEFAULT NULL,
  `email` varchar(80) DEFAULT NULL,
  `message` varchar(255) DEFAULT NULL,
  `expire` int(10) unsigned DEFAULT NULL,
  `ban_creator` int(10) unsigned NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`)
) ENGINE=MyISAM;
INSERT INTO `pun_bans` VALUES (1,'bannedguy','1.2.3.4 5.6.7.8',NULL,'spam',NULL,2),(2,NULL,NULL,'spam.example','spam domain',NULL,2),(3,'old',NULL,NULL,'expired',1000,2);

CREATE TABLE `pun_reports` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `post_id` int(10) unsigned NOT NULL DEFAULT 0,
  `topic_id` int(10) unsigned NOT NULL DEFAULT 0,
  `forum_id` int(10) unsigned NOT NULL DEFAULT 0,
  `reported_by` int(10) unsigned NOT NULL DEFAULT 0,
  `created` int(10) unsigned NOT NULL DEFAULT 0,
  `message` text DEFAULT NULL,
  `zapped` int(10) unsigned DEFAULT NULL,
  `zapped_by` int(10) unsigned DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=MyISAM;
INSERT INTO `pun_reports` VALUES (1,102,10,1,3,1300000400,'spam link',1300000500,2),(2,100,10,1,5,1300000400,'great post, visit [url=http://casino.example/]my site[/url]',NULL,NULL),(3,999,10,1,3,1300000400,'gone',NULL,NULL);
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
-- Dump completed

CREATE TABLE `pun_pun_pm_messages` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `sender_id` int(10) unsigned NOT NULL DEFAULT 0,
  `receiver_id` int(10) unsigned NOT NULL DEFAULT 0,
  `lastedited_at` int(10) unsigned NOT NULL DEFAULT 0,
  `read_at` int(10) unsigned NOT NULL DEFAULT 0,
  `subject` varchar(255) NOT NULL DEFAULT '',
  `body` text,
  `status` varchar(9) NOT NULL DEFAULT 'draft',
  `deleted_by_sender` tinyint(1) NOT NULL DEFAULT 0,
  `deleted_by_receiver` tinyint(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`)
) ENGINE=MyISAM;
INSERT INTO `pun_pun_pm_messages` VALUES (1,3,4,1300000600,1300000700,'Hi bob','[b]Hello[/b] there','read',0,0),(2,4,3,1300000800,0,'Re: Hi bob','Hi','delivered',1,0),(3,3,4,1300000900,0,'draft','unfinished','draft',0,0);
